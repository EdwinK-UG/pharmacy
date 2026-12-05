/**
 * "Local network" under Devices & sync (ADR-027 §6): one status line, the QR code and the PC's
 * address on the hub. Nothing about WebRTC, ports or certificates.
 */
import { useMemo, useState } from 'react';
import { renderSVG } from 'uqr';
import { CameraScanner } from '../../ui/CameraScanner.js';
import { Banner, Button } from '../../ui/components.js';
import { acceptScannedLanLink, setHubSwitch } from './lan-link.js';
import { LAN_FULL, getLanService, lanStatusLine, useLanStatus } from './lan-service.js';

export function LocalNetworkCard() {
  const s = useLanStatus();
  const [scanning, setScanning] = useState(false);
  const [badCode, setBadCode] = useState(false);
  const qr = useMemo(() => (s.link ? renderSVG(s.link, { ecc: 'M', border: 2 }) : null), [s.link]);

  return (
    <section className="ds-card space-y-2 p-4" data-testid="local-network">
      <h3 className="text-sm font-semibold text-fg-1">Local network</h3>
      <p className="text-sm" data-testid="lan-status">
        {lanStatusLine(s)}
      </p>
      <p className="text-xs text-fg-3">
        Keeps the devices in step on the pharmacy&rsquo;s Wi-Fi, even with no internet.
      </p>
      {s.mode === 'off' && !s.canHost && (
        <p className="text-sm text-fg-2" data-testid="lan-scan-hint">
          Scan the code on the PC.
        </p>
      )}
      {s.problem && (
        <Banner tone="low" data-testid="lan-problem">
          {s.problem}
        </Banner>
      )}
      {s.mode === 'hub' && s.problem === LAN_FULL && (
        <Button
          size="sm"
          variant="secondary"
          data-testid="lan-start-afresh"
          onClick={() => void getLanService()?.startAfresh()}
        >
          Start the local network afresh
        </Button>
      )}

      {s.mode === 'hub' && qr && (
        <div className="space-y-2">
          <div
            className="w-48 rounded bg-white p-1"
            role="img"
            aria-label="QR code to connect a device on the local network"
            data-testid="lan-qr"
            // uqr renders plain SVG from the link; no user input reaches it unescaped.
            dangerouslySetInnerHTML={{ __html: qr }}
          />
          <p className="text-sm text-fg-2">Scan this with each phone.</p>
          <p className="text-xs text-fg-3" data-testid="lan-address">
            This computer&rsquo;s address: {s.addrs.map((a) => a.split(':')[0]).join(', ')}
          </p>
          <details className="text-sm">
            <summary className="cursor-pointer text-sm text-fg-2">
              Cannot scan? Show the link
            </summary>
            <div className="mt-1 flex items-start gap-2">
              <textarea
                readOnly
                data-testid="lan-link"
                aria-label="Link to the local network"
                value={s.link ?? ''}
                rows={3}
                onFocus={(e) => e.currentTarget.select()}
                className="w-full rounded-lg border border-border-1 p-2 font-mono text-[11px] break-all"
              />
              <Button
                size="sm"
                variant="secondary"
                data-testid="lan-copy-link"
                onClick={() =>
                  void navigator.clipboard?.writeText(s.link ?? '').catch(() => undefined)
                }
              >
                Copy
              </Button>
            </div>
          </details>
        </div>
      )}

      {s.canHost && s.mode !== 'client' && (
        <Button
          size="sm"
          variant="secondary"
          data-testid="lan-hub-switch"
          onClick={() => setHubSwitch(s.mode !== 'hub')}
        >
          {s.mode === 'hub' ? 'Turn off' : 'Turn on'}
        </Button>
      )}

      {s.mode !== 'hub' && (
        <Button
          size="sm"
          variant="secondary"
          data-testid="lan-scan"
          onClick={() => {
            setBadCode(false);
            setScanning(true);
          }}
        >
          Scan the code on the PC
        </Button>
      )}
      {badCode && (
        <Banner tone="low">That is not the local network code. Scan the one on the PC.</Banner>
      )}
      {scanning && (
        <CameraScanner
          title="Scan the code on the PC"
          onClose={() => setScanning(false)}
          onDetected={(text) => {
            setScanning(false);
            if (!acceptScannedLanLink(text)) setBadCode(true);
          }}
        />
      )}
    </section>
  );
}
