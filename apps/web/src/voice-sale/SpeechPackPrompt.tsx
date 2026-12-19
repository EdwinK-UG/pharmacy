import { useEffect, useRef, useState } from 'react';
import { Button } from '../ui/components.js';
import { canInstallOnDeviceSpeechPack, installOnDeviceSpeechPack } from './speech.js';

/**
 * Shown when the browser's local English speech pack is missing or downloading. A click asks
 * the browser to download its own pack. Typing always stays available; recognition is never
 * sent online.
 */
export function SpeechPackPrompt({
  status,
  globalObj,
  onChanged,
}: {
  status: 'downloadable' | 'downloading';
  globalObj?: unknown;
  onChanged: () => void;
}) {
  const [state, setState] = useState<'idle' | 'downloading' | 'failed'>('idle');
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  // When another window started the download, no install promise will notify
  // this panel. Recheck availability locally until it leaves the pending state.
  useEffect(() => {
    if (status !== 'downloading') return;
    const timer = window.setInterval(onChanged, 2500);
    return () => window.clearInterval(timer);
  }, [status, onChanged]);

  if (status === 'downloading' || state === 'downloading') {
    return (
      <span data-testid="voice-sale-pack-downloading">
        Downloading the English speech pack on this computer. Type the order meanwhile.
      </span>
    );
  }
  if (!canInstallOnDeviceSpeechPack(globalObj)) {
    return (
      <span data-testid="voice-sale-pack-unsupported">
        Local English speech pack missing. This browser can’t download it from here. Type the order.
      </span>
    );
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <span>Local English speech pack missing. Type the order, or download it once.</span>
      <Button
        size="sm"
        variant="secondary"
        data-testid="voice-sale-pack-install-btn"
        onClick={() => {
          setState('downloading');
          void installOnDeviceSpeechPack('en-US', globalObj).then((result) => {
            if (!live.current) return;
            setState(result === 'available' || result === 'downloading' ? 'idle' : 'failed');
            onChanged();
          });
        }}
      >
        Download English speech pack
      </Button>
      {state === 'failed' && (
        <span role="alert" data-testid="voice-sale-pack-failed">
          The speech pack did not download. Type the order, or try again.
        </span>
      )}
    </span>
  );
}
