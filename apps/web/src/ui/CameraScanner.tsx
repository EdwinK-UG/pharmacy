import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isAndroidShell } from './is-android-shell.js';
import { AuthContext } from '../auth/context.js';
import { Banner, Button, Modal } from './components.js';
import { Icon } from './Icon.js';

/** How often a frame is read, ms. About five reads a second keeps a low-end PC cool. */
const FRAME_INTERVAL_MS = 220;
const MAX_SIDE = 960;

/**
 * Scan with the camera: getUserMedia + zxing-wasm (local, offline). Reads GS1 DataMatrix, EAN, UPC,
 * Code 128 and QR. The photo fallback opens the device's image picker, even if the live camera
 * is missing or refused.
 */
export function CameraScanner({
  onDetected,
  onClose,
  untilThen,
  title = 'Scan with camera',
}: {
  onDetected: (text: string) => void;
  onClose: () => void;
  /** What to do on a phone too old to read barcodes, when typing a name is not it. */
  untilThen?: string;
  title?: string;
}) {
  const videoPanel = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [starting, setStarting] = useState(true);
  const done = useRef(false);
  // Count-only and first-run cameras have no signed-in session. Keep this component
  // independent of the till and discard results if its original operator changes.
  const auth = useContext(AuthContext);
  const [session] = useState(auth?.user);
  const validSession = useRef(true);
  useLayoutEffect(() => {
    if (auth?.user !== session) validSession.current = false;
  }, [auth?.user, session]);
  const photo = useRef<HTMLInputElement>(null);
  const readingPhoto = useRef(false);
  const [picking, setPicking] = useState(false);
  const pauseForPhoto = useCallback((active: boolean) => {
    if (!isAndroidShell()) return;
    readingPhoto.current = active;
    setPicking(active);
  }, []);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (!isAndroidShell()) return;
    // Android's image picker also backgrounds the WebView. Keep the picker alive, but
    // release the live camera and invalidate any pending frame when the app is hidden.
    const visibility = () => setPaused(document.hidden);
    const picker = photo.current;
    const cancel = () => pauseForPhoto(false);
    picker?.addEventListener('cancel', cancel);
    document.addEventListener('visibilitychange', visibility);
    visibility();
    return () => {
      picker?.removeEventListener('cancel', cancel);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [pauseForPhoto]);
  // Callers pass inline functions that change on every render: keep them in refs so a parent
  // re-render never restarts the camera.
  const onDetectedRef = useRef(onDetected);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onDetectedRef.current = onDetected;
    onCloseRef.current = onClose;
  });
  // A locked till must not keep scanning into the cart behind the PIN screen.
  const locked = auth !== null && auth.user === null;
  useEffect(() => {
    if (locked) onCloseRef.current();
  }, [locked]);

  const finish = useCallback((text: string) => {
    if (
      done.current ||
      (isAndroidShell() && (!validSession.current || document.hidden || !videoPanel.current))
    )
      return;
    done.current = true;
    onDetectedRef.current(text);
    onCloseRef.current();
  }, []);

  const cameraPaused = isAndroidShell() && (paused || locked || picking || !!problem);
  useEffect(() => {
    if (cameraPaused || (isAndroidShell() && document.hidden)) return;
    let stream: MediaStream | null = null;
    let timer = 0;
    let stopped = false;
    const canvas = document.createElement('canvas');

    async function start() {
      if (isAndroidShell()) {
        const { barcodeReaderProblem } = await import('../pos/zxing-scanner.js');
        if (stopped) return;
        const tooOld = barcodeReaderProblem(untilThen);
        if (tooOld) {
          setProblem(tooOld);
          setStarting(false);
          return;
        }
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        setProblem('This device or browser cannot open a camera here.');
        setStarting(false);
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } },
          audio: false,
        });
      } catch (err) {
        if (stopped) return;
        const name = err instanceof DOMException ? err.name : '';
        setProblem(
          name === 'NotAllowedError'
            ? 'Camera permission was refused. Allow the camera for this site, or use a photo.'
            : 'No camera could be opened. Use a photo of the barcode instead.',
        );
        setStarting(false);
        return;
      }
      if (stopped) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const el = video.current;
      if (!el) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      el.srcObject = stream;
      await el.play().catch(() => undefined);
      if (stopped) return;
      setStarting(false);
      const { decodeBarcodeFromImageData } = await import('../pos/zxing-scanner.js');
      const tick = async () => {
        if (stopped || done.current) return;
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
              if (stopped || readingPhoto.current) return;
              if (text) {
                finish(text);
                return;
              }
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
  }, [finish, cameraPaused, untilThen]);

  useEffect(() => {
    // Capture phase: Escape closes only the camera, not the dialog behind it.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  async function fromFile(file: File | null) {
    if (!file) {
      pauseForPhoto(false);
      return;
    }
    pauseForPhoto(true);
    try {
      const { decodeBarcodeFromBlob } = await import('../pos/zxing-scanner.js');
      const text = await decodeBarcodeFromBlob(file, untilThen);
      if (text) finish(text);
      else setProblem('No barcode found in that photo. Try again, closer and in good light.');
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err));
    } finally {
      pauseForPhoto(false);
    }
  }

  return (
    <Modal label={title} size="sm" data-testid="camera-scanner">
      <div ref={videoPanel} className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xl font-bold">{title}</h3>
          <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close camera">
            <Icon name="x" />
          </Button>
        </div>
        {problem ? (
          <Banner tone="low" role="alert" data-testid="camera-problem">
            {problem}
          </Banner>
        ) : (
          <div className="relative overflow-hidden rounded-[var(--r-lg)] bg-black">
            <video
              ref={video}
              playsInline
              muted
              className="aspect-[4/3] w-full object-cover"
              data-testid="camera-video"
            />
            <div className="pointer-events-none absolute inset-6 rounded-[var(--r-lg)] border-2 border-white/80" />
            {starting && (
              <div className="absolute inset-0 grid place-items-center text-sm text-white">
                Opening the camera…
              </div>
            )}
          </div>
        )}
        <p className="text-sm text-fg-2">
          Hold the barcode inside the frame. It is read on this device; nothing is uploaded.
        </p>
        <label className="ds-btn cursor-pointer" data-variant="secondary" data-size="md">
          <Icon name="camera" size={16} />
          Use a photo instead
          {/* Omitting capture lets iOS offer the Photo Library in its image picker. */}
          <input
            type="file"
            accept="image/*"
            className="hidden"
            data-testid="camera-file"
            ref={photo}
            onClick={() => pauseForPhoto(true)}
            onChange={(e) => {
              void fromFile(e.target.files?.[0] ?? null);
              e.target.value = '';
            }}
          />
        </label>
      </div>
    </Modal>
  );
}

/** The "Scan with camera" button: opens the scanner and hands back the decoded text. */
export function CameraScanButton({
  onDetected,
  label = 'Scan with this device’s camera',
  shortLabel,
  size = 'md',
  variant = 'secondary',
  testId = 'scan-camera-btn',
  iconOnlyOnPhone,
  className,
}: {
  onDetected: (text: string) => void;
  label?: string;
  /** What the button shows when the full label is too long (the name for screen readers stays `label`). */
  shortLabel?: string;
  size?: 'sm' | 'md' | 'lg';
  variant?: 'secondary' | 'primary' | 'tonal' | 'ghost';
  testId?: string;
  iconOnlyOnPhone?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  return (
    <>
      <Button
        variant={variant}
        size={size}
        data-testid={testId}
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        {...(className ? { className } : {})}
        onClick={() => setOpen(true)}
      >
        <Icon name="camera" size={18} />
        <span className={iconOnlyOnPhone ? 'ds-hide-narrow' : undefined}>
          {shortLabel ?? label}
        </span>
      </Button>
      {open && <CameraScanner onDetected={onDetected} onClose={close} />}
    </>
  );
}
