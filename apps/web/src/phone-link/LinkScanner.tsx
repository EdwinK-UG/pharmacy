import { useEffect, useRef, useState } from 'react';
import { Banner } from '../ui/components.js';
import { createRepeatFilter } from './scan-feedback.js';

const FRAME_INTERVAL_MS = 200;
const MAX_SIDE = 960;
/**
 * Continuous camera scanning for the phone page: it keeps reading until stopped, and calls
 * `onScan` once for every new barcode (local zxing-wasm; nothing is uploaded by the scanner itself).
 */
export function LinkScanner({ onScan }: { onScan: (text: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [starting, setStarting] = useState(true);
  const onScanRef = useRef(onScan);
  useEffect(() => {
    onScanRef.current = onScan;
  });

  useEffect(() => {
    let stream: MediaStream | null = null;
    let timer = 0;
    let stopped = false;
    const canvas = document.createElement('canvas');
    const isNew = createRepeatFilter();
    async function start() {
      if (!navigator.mediaDevices?.getUserMedia) {
        setProblem('This phone or browser cannot open a camera here.');
        setStarting(false);
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } },
          audio: false,
        });
      } catch (err) {
        setProblem(
          err instanceof DOMException && err.name === 'NotAllowedError'
            ? 'Camera permission was refused. Allow the camera for this site and try again.'
            : 'No camera could be opened.',
        );
        setStarting(false);
        return;
      }
      if (stopped) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const el = video.current;
      if (!el) return;
      el.srcObject = stream;
      await el.play().catch(() => undefined);
      setStarting(false);
      const { decodeBarcodeFromImageData } = await import('../pos/zxing-scanner.js');
      const tick = async () => {
        if (stopped) return;
        if (el.readyState >= 2 && el.videoWidth > 0) {
          const scale = Math.min(1, MAX_SIDE / Math.max(el.videoWidth, el.videoHeight));
          canvas.width = Math.round(el.videoWidth * scale);
          canvas.height = Math.round(el.videoHeight * scale);
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          if (ctx) {
            ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
            try {
              const text = await decodeBarcodeFromImageData(
                ctx.getImageData(0, 0, canvas.width, canvas.height),
              );
              if (text && isNew(text, Date.now())) onScanRef.current(text);
            } catch {
              // A frame that cannot be read is skipped.
            }
          }
        }
        timer = window.setTimeout(() => void tick(), FRAME_INTERVAL_MS);
      };
      void tick();
    }
    void start();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  if (problem) {
    return (
      <Banner tone="low" role="alert" data-testid="link-camera-problem">
        {problem}
      </Banner>
    );
  }
  return (
    <div className="relative overflow-hidden rounded-[var(--r-lg)] bg-black">
      <video
        ref={video}
        playsInline
        muted
        className="aspect-[4/3] w-full object-cover"
        data-testid="link-camera-video"
      />
      <div className="pointer-events-none absolute inset-6 rounded-[var(--r-lg)] border-2 border-white/80" />
      {starting && (
        <div className="absolute inset-0 grid place-items-center text-sm text-white">
          Opening the camera…
        </div>
      )}
    </div>
  );
}
