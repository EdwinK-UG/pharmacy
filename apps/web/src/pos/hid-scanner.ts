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
  /** Android: suppress scanner terminators on focused buttons even outside the cart. */
  guardButton?: () => boolean;
  /** Minimum scanned string length to qualify as a barcode/GS1 payload (default: 6). */
  minLength?: number;
  /**
   * After this many characters in one fast run, the run is taken for a scanner and its further
   * characters are kept off the screen (default: 3). The first ones reach the focused field as usual.
   */
  burstChars?: number;
  /**
   * Optional single character the scanner sends in place of the GS1 group separator.
   * Defaults to the value stored under `GS1_SEPARATOR_SUBSTITUTE_KEY` (if any), read once when the
   * listener is attached. Ctrl+] / keyCode 29 / `\x1d` are always mapped to FNC1.
   */
  groupSeparatorSubstitute?: string | null;
  /**
   * May this key be read as part of a scan? Checked on every key: when it says no, the key is left
   * alone (a locked till, an open dialog, another field that should get the scan). Default: yes.
   */
  accept?: (e: KeyboardEvent) => boolean;
  /**
   * Is a finished run (Enter, at least `minLength` characters) a scan? Only then is the Enter kept
   * from the page and `onScan` called. Otherwise the run is given back (`onRelease`) and the Enter
   * goes on to the focused field as usual: a fast-typed word is a search, not a scan. Default: yes.
   */
  isScan?: (payload: string) => boolean;
  /**
   * A scan. `typed` is the start of the run that reached the focused field before the run was taken
   * for a scanner (the rest was kept off the screen): the caller clears it from that field.
   */
  onScan: (raw: string, info: { typed: string }) => void;
  /**
   * Characters kept off the screen for a run that did not end as a scan (a pause, a short run, a
   * word): they belong to the focused field after all, so the caller puts them back there, after
   * the run's `typed` start. Without this, such characters would be lost.
   */
  onRelease?: (text: string) => void;
  /** Characters kept off the screen are given back when no key follows for this long (100 ms). */
  releaseAfterMs?: number;
}

/** Keys that end a run: a person editing or moving, never part of a scan. */
const RUN_ENDING_KEYS = new Set([
  'Tab',
  'Backspace',
  'Delete',
  'Escape',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
]);

/**
 * Attaches a global keydown listener that detects USB/Bluetooth HID barcode scanner bursts
 * by inter-keystroke timing (<35 ms between characters, terminated by Enter), regardless of
 * which element currently has focus (PLAN §4.3).
 *
 * Timing uses each key's own time stamp (`KeyboardEvent.timeStamp`, when the key was pressed),
 * never the time the page gets round to handling it: on a busy PC the page handles the keys of one
 * scan far apart, and a scan was read short and refused (review R3-M6). Once a run is taken for a
 * scanner, its further characters are kept off the screen (each one re-rendered the whole Sell
 * screen, R3-P2) and given back (`onRelease`) if the run does not end as a scan, or when no more
 * keys come for `releaseAfterMs` (a scanner set up without Enter: the code still shows).
 */
export function attachHidScannerListener(options: HidScannerOptions): () => void {
  const maxInterCharMs = options.maxInterCharMs ?? 35;
  const minLength = options.minLength ?? 6;
  const burstChars = Math.max(2, options.burstChars ?? 3);
  const releaseAfterMs = options.releaseAfterMs ?? 100;
  // Read once: a localStorage read on every key of every scan is wasted work (R3-N4).
  const substitute =
    options.groupSeparatorSubstitute === undefined
      ? readGroupSeparatorSubstitute()
      : options.groupSeparatorSubstitute;

  /** The current run: all of it, and the part kept off the screen (always its end). */
  let buffer = '';
  let held = '';
  let lastKeyTime = 0;
  let releaseTimer: ReturnType<typeof setTimeout> | null = null;

  const keyTime = (e: KeyboardEvent) => (e.timeStamp > 0 ? e.timeStamp : performance.now());

  /** Gives the characters kept off the screen back to the field; the run itself goes on. */
  function release(): void {
    if (releaseTimer !== null) clearTimeout(releaseTimer);
    releaseTimer = null;
    const giveBack = held;
    held = '';
    if (giveBack) options.onRelease?.(giveBack);
  }

  /** Ends the run: it was not a scan. */
  function endRun(): void {
    release();
    buffer = '';
    lastKeyTime = 0;
  }

  function hold(ch: string): void {
    held += ch;
    if (releaseTimer !== null) clearTimeout(releaseTimer);
    releaseTimer = setTimeout(release, releaseAfterMs);
  }

  let lastPrintable = -Infinity;
  function onKeyDown(e: KeyboardEvent) {
    const now = keyTime(e);
    // A partial barcode or a scan during a dialog must never click Cash, Complete or Approve.
    // Keep ordinary keyboard navigation (including Enter with no burst) available.
    const guard = options.guardButton?.() ?? false;
    if (guard && e.key === 'Enter' && now - lastPrintable < 500) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (guard && e.key.length === 1 && !e.metaKey && !e.altKey && !e.ctrlKey) {
      if (now - lastPrintable < 500 && ['+', '-', '='].includes(e.key)) e.preventDefault();
      lastPrintable = now;
    } else if (e.key !== 'Shift' && e.key !== 'Enter') lastPrintable = -Infinity;
    if (options.accept && !options.accept(e)) {
      if (buffer) endRun();
      return;
    }
    if (lastKeyTime > 0 && now - lastKeyTime > maxInterCharMs) endRun();

    // GS1 group separator (Ctrl+], keyCode 29, \x1d or the configured substitute) => FNC1.
    if (!e.metaKey && isGroupSeparatorKey(e, substitute)) {
      e.preventDefault();
      buffer += GS1_FNC1;
      if (buffer.length >= burstChars) hold(GS1_FNC1);
      lastKeyTime = now;
      return;
    }

    if (e.ctrlKey || e.metaKey || e.altKey) return;

    if (e.key === 'Enter') {
      if (buffer.length >= minLength && (options.isScan?.(buffer) ?? true)) {
        e.preventDefault();
        e.stopPropagation();
        if (releaseTimer !== null) clearTimeout(releaseTimer);
        releaseTimer = null;
        const payload = buffer;
        // What reached the field: the start of the run, and anything given back since.
        const typed = buffer.slice(0, buffer.length - held.length);
        buffer = '';
        held = '';
        lastKeyTime = 0;
        options.onScan(payload, { typed });
        return;
      }
      // Not a scan: whatever was kept off the screen goes back first, then the Enter goes on.
      endRun();
      return;
    }

    if (e.key.length === 1) {
      buffer += e.key;
      lastKeyTime = now;
      if (buffer.length >= burstChars) {
        // A scanner, not a person: keep the rest of the code off the screen.
        e.preventDefault();
        hold(e.key);
      }
      return;
    }

    // Tab, Backspace, an arrow...: a person, so the run was not a scan. (Shift, which a scanner
    // sends before a capital letter, and other keys leave the run alone.)
    if (buffer && RUN_ENDING_KEYS.has(e.key)) endRun();
  }

  window.addEventListener('keydown', onKeyDown, true);
  return () => {
    if (releaseTimer !== null) clearTimeout(releaseTimer);
    window.removeEventListener('keydown', onKeyDown, true);
  };
}
