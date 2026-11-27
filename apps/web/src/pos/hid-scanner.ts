export interface HidScannerOptions {
  /** Maximum inter-character interval in ms for HID scanner burst detection (default: 35ms). */
  maxInterCharMs?: number;
  /** Minimum scanned string length to qualify as a barcode/GS1 payload (default: 6). */
  minLength?: number;
  onScan: (raw: string) => void;
}

/**
 * Attaches a global keydown listener that detects USB/Bluetooth HID barcode scanner bursts
 * by inter-keystroke timing (<35 ms between characters, terminated by Enter), regardless of
 * which element currently has focus (PLAN §4.3).
 */
export function attachHidScannerListener(options: HidScannerOptions): () => void {
  const maxInterCharMs = options.maxInterCharMs ?? 35;
  const minLength = options.minLength ?? 6;

  let buffer = '';
  let lastKeyTime = 0;

  function onKeyDown(e: KeyboardEvent) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    const now = performance.now();
    if (lastKeyTime > 0 && now - lastKeyTime > maxInterCharMs) {
      buffer = '';
    }

    if (e.key === 'Enter') {
      if (buffer.length >= minLength) {
        e.preventDefault();
        e.stopPropagation();
        const payload = buffer;
        buffer = '';
        lastKeyTime = 0;
        options.onScan(payload);
        return;
      }
      buffer = '';
      lastKeyTime = 0;
      return;
    }

    if (e.key.length === 1) {
      buffer += e.key;
      lastKeyTime = now;
    }
  }

  window.addEventListener('keydown', onKeyDown, true);
  return () => {
    window.removeEventListener('keydown', onKeyDown, true);
  };
}
