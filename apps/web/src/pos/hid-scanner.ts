/** GS1 FNC1 / ASCII Group Separator (GS, 0x1D) that terminates variable-length AIs. */
export const GS1_FNC1 = '\u001d';

/** localStorage key holding an optional single-character substitute the scanner sends for FNC1. */
export const GS1_SEPARATOR_SUBSTITUTE_KEY = 'dawa.scanner.gs1SeparatorSubstitute';

/** Reads the configured FNC1 substitute character (e.g. `|` or `~`), or null when none is set. */
export function readGroupSeparatorSubstitute(): string | null {
  try {
    const v = window.localStorage.getItem(GS1_SEPARATOR_SUBSTITUTE_KEY);
    return v && v.length === 1 ? v : null;
  } catch {
    return null;
  }
}

type KeyLike = Pick<KeyboardEvent, 'key' | 'ctrlKey'> &
  Partial<Pick<KeyboardEvent, 'keyCode' | 'code' | 'metaKey' | 'altKey'>>;

/**
 * True when a key event is the GS1 group separator (FNC1). HID scanners emit it as Ctrl+]
 * (ASCII GS / keyCode 29), as a raw `\x1d` key, or as a configured substitute character.
 */
export function isGroupSeparatorKey(e: KeyLike, substitute: string | null = null): boolean {
  if (e.key === GS1_FNC1) return true;
  if (e.keyCode === 29) return true;
  if (e.ctrlKey && !e.altKey && (e.key === ']' || e.code === 'BracketRight')) return true;
  return substitute !== null && substitute.length === 1 && !e.ctrlKey && e.key === substitute;
}

/**
 * Shared key handling for an input a HID scanner types into: a group-separator key (Ctrl+] and the
 * like, which a browser does not insert by itself) is appended as FNC1. Returns true when handled.
 */
export function handleGs1Key(
  e: { nativeEvent: KeyLike; preventDefault(): void },
  append: (fnc1: string) => void,
): boolean {
  if (!isGroupSeparatorKey(e.nativeEvent, readGroupSeparatorSubstitute())) return false;
  e.preventDefault();
  append(GS1_FNC1);
  return true;
}

/** Replaces every occurrence of the configured substitute character in a scanned string with FNC1. */
export function mapGroupSeparatorSubstitute(raw: string, substitute: string | null): string {
  if (!substitute || substitute.length !== 1) return raw;
  return raw.split(substitute).join(GS1_FNC1);
}

export interface HidScannerOptions {
  /** Maximum inter-character interval in ms for HID scanner burst detection (default: 35ms). */
  maxInterCharMs?: number;
  /** Minimum scanned string length to qualify as a barcode/GS1 payload (default: 6). */
  minLength?: number;
  /**
   * Optional single character the scanner sends in place of the GS1 group separator.
   * Defaults to the value stored under `GS1_SEPARATOR_SUBSTITUTE_KEY` (if any). Ctrl+] / keyCode 29
   * / `\x1d` are always mapped to FNC1.
   */
  groupSeparatorSubstitute?: string | null;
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
    const now = performance.now();
    const substitute =
      options.groupSeparatorSubstitute === undefined
        ? readGroupSeparatorSubstitute()
        : options.groupSeparatorSubstitute;

    // GS1 group separator (Ctrl+], keyCode 29, \x1d or the configured substitute) => FNC1.
    if (!e.metaKey && isGroupSeparatorKey(e, substitute)) {
      if (lastKeyTime > 0 && now - lastKeyTime > maxInterCharMs) buffer = '';
      e.preventDefault();
      buffer += GS1_FNC1;
      lastKeyTime = now;
      return;
    }

    if (e.ctrlKey || e.metaKey || e.altKey) return;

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
