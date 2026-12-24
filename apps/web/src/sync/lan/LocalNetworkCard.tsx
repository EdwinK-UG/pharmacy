/**
 * "Local network" under Devices & sync (ADR-027 §6): one status line, the QR code and the PC's
 * address on the hub. Nothing about WebRTC, ports or certificates.
 */
import { useMemo, useState } from 'react';
import { renderSVG } from 'uqr';
import { isAndroidShell } from '../../android-shell.js';
import { CameraScanner } from '../../ui/CameraScanner.js';
import { Banner, Button } from '../../ui/components.js';
import {
  acceptScannedLanLink,
  setHubSwitch,
  setTillsPerAddress,
  tillsPerAddress,
} from './lan-link.js';
import { LAN_FULL, getLanService, lanStatusLine, useLanStatus } from './lan-service.js';

export function LocalNetworkCard() {
  const s = useLanStatus();
  const [scanning, setScanning] = useState(false);
  const [link, setLink] = useState('');
  const [badCode, setBadCode] = useState(false);
  const [perAddress, setPerAddress] = useState(() => tillsPerAddress());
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
      {!s.problem && s.historyProgress && <Banner tone="brand">{s.historyProgress}</Banner>}
      {s.firewall === 'asking' && (
        <p className="text-sm text-fg-2" data-testid="lan-firewall-asking">
          So that phones can reach this computer on any network, Windows will now ask &ldquo;Do you
          want to allow this app to make changes to your device?&rdquo; Choose Yes.
        </p>
      )}
      {(s.firewall === 'declined' || s.firewall === 'failed') && (
        <Banner tone="low" data-testid={`lan-firewall-${s.firewall}`}>
          {s.firewall === 'declined'
            ? 'Windows Firewall was not allowed: phones may not reach this computer on some networks.'
            : 'Windows could not add the firewall rule: phones may not reach this computer on some networks.'}{' '}
          <Button
            size="sm"
            variant="secondary"
            data-testid="lan-firewall-retry"
            onClick={() => void getLanService()?.allowFirewall()}
          >
            Try again
          </Button>
        </Banner>
      )}
      {s.firewall === 'wait' && (
        <p className="text-sm text-fg-2" data-testid="lan-firewall-wait">
          Wait a moment, then press Try again.
        </p>
      )}
      {s.firewall === 'blocked' && (
        <Banner tone="low" data-testid="lan-firewall-blocked">
          Windows is blocking phones. Allow DawaTill in Windows Firewall.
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

      {s.canHost && s.mode !== 'client' && (
        <details className="text-sm">
          <summary className="cursor-pointer text-fg-2">Advanced</summary>
          <label className="mt-2 flex items-center gap-2 text-xs text-fg-2">
            Tills that share one network address
            <select
              className="rounded border border-border-1 px-1 py-0.5"
              data-testid="lan-tills-per-address"
              value={perAddress}
              onChange={(e) => {
                const n = Number(e.target.value);
                setPerAddress(n);
                setTillsPerAddress(n);
              }}
            >
              {[...new Set([1, 2, 4, 8, 16, perAddress])]
                .sort((x, y) => x - y)
                .map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
            </select>
          </label>
          <p className="mt-1 text-xs text-fg-3">
            Leave at 2 unless several tills connect through a router of their own on the
            shop&rsquo;s Wi-Fi. A change restarts the local network by itself.
          </p>
        </details>
      )}

      {s.mode === 'client' && (
        <details className="text-sm">
          <summary className="cursor-pointer text-fg-2">Advanced</summary>
          <p className="mt-1 text-xs text-fg-3">
            This device stops using the PC&rsquo;s local network until you scan its code again.
          </p>
          <Button
            size="sm"
            variant="secondary"
            className="mt-2"
            data-testid="lan-forget-hub"
            onClick={() => getLanService()?.forgetHub()}
          >
            Stop using this PC
          </Button>
        </details>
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
      {isAndroidShell() && s.mode !== 'hub' && (
        <details className="text-sm">
          <summary>Paste local network link</summary>
          <p className="my-2">
            Use the link under Local network on the PC after joining the pharmacy.
          </p>
          <input
            type="password"
            className="w-full rounded-lg border p-2"
            aria-label="Local network link"
            autoComplete="off"
            value={link}
            onChange={(e) => setLink(e.target.value)}
          />
          <Button
            size="sm"
            disabled={!link.trim()}
            onClick={() => {
              setBadCode(!acceptScannedLanLink(link));
              setLink('');
            }}
          >
            Connect to PC
          </Button>
        </details>
      )}
      {badCode && (
        <Banner tone="low">That is not the local network code. Scan the one on the PC.</Banner>
      )}
      {scanning && (
        <CameraScanner
          title="Scan the code on the PC"
          untilThen="use Paste local network link"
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
