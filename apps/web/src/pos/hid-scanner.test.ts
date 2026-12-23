import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attachHidScannerListener,
  GS1_FNC1,
  isGroupSeparatorKey,
  mapGroupSeparatorSubstitute,
} from './hid-scanner.js';

describe('GS1 group separator mapping for HID scanners', () => {
  it('recognises Ctrl+], keyCode 29 and the raw GS character', () => {
    expect(isGroupSeparatorKey({ key: ']', ctrlKey: true })).toBe(true);
    expect(isGroupSeparatorKey({ key: 'Unidentified', ctrlKey: true, code: 'BracketRight' })).toBe(
      true,
    );
    expect(isGroupSeparatorKey({ key: 'x', ctrlKey: false, keyCode: 29 })).toBe(true);
    expect(isGroupSeparatorKey({ key: GS1_FNC1, ctrlKey: false })).toBe(true);
  });

  it('does not treat ordinary keys or a plain ] as FNC1', () => {
    expect(isGroupSeparatorKey({ key: ']', ctrlKey: false })).toBe(false);
    expect(isGroupSeparatorKey({ key: 'a', ctrlKey: true })).toBe(false);
    expect(isGroupSeparatorKey({ key: '|', ctrlKey: false })).toBe(false);
  });

  it('maps a configured substitute character only when configured', () => {
    expect(isGroupSeparatorKey({ key: '|', ctrlKey: false }, '|')).toBe(true);
    expect(isGroupSeparatorKey({ key: '~', ctrlKey: false }, '|')).toBe(false);
    expect(mapGroupSeparatorSubstitute('10AB|17270100', '|')).toBe(`10AB${GS1_FNC1}17270100`);
    expect(mapGroupSeparatorSubstitute('10AB|17270100', null)).toBe('10AB|17270100');
  });
});

/**
 * The scanner listener, driven by synthetic keys with chosen time stamps (`timeStamp`, when the key
 * was pressed) while the page's own clock (`performance.now`, when the page handles it) runs slow,
 * as on a busy PC. A real scanner cannot be reproduced in a browser test: Playwright waits for each
 * key to be handled before it sends the next one (review R3-M6, R3 T1).
 */
describe('attachHidScannerListener', () => {
  interface FakeKey {
    key: string;
    timeStamp: number;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    defaultPrevented: boolean;
    propagationStopped: boolean;
    preventDefault(): void;
    stopPropagation(): void;
  }
  let listener: ((e: KeyboardEvent) => void) | null = null;
  let pageClock = 0;
  let storageReads = 0;

  beforeEach(() => {
    listener = null;
    pageClock = 1_000;
    storageReads = 0;
    vi.stubGlobal('window', {
      addEventListener: (_t: string, fn: (e: KeyboardEvent) => void) => {
        listener = fn;
      },
      removeEventListener: () => {
        listener = null;
      },
      localStorage: {
        getItem: () => {
          storageReads += 1;
          return null;
        },
      },
    });
    vi.spyOn(performance, 'now').mockImplementation(() => pageClock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** Presses `key` at hardware time `at`; the page handles it `handleCostMs` later than the last one. */
  function press(key: string, at: number, opts: { ctrl?: boolean; handleCostMs?: number } = {}) {
    pageClock += opts.handleCostMs ?? 0;
    const e: FakeKey = {
      key,
      timeStamp: at,
      ctrlKey: opts.ctrl ?? false,
      metaKey: false,
      altKey: false,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
      },
    };
    if (!listener) throw new Error('listener not attached');
    listener(e as unknown as KeyboardEvent);
    return e;
  }
  /** A scanner: every key 4 ms apart in hardware time; a slow page handles each 50 ms later. */
  function scan(code: string, start: number, handleCostMs = 50, enter = true) {
    const keys = [...code].map((ch, i) => press(ch, start + i * 4, { handleCostMs }));
    const end = enter ? press('Enter', start + code.length * 4, { handleCostMs }) : null;
    return { keys, end };
  }

  it('protects Android actions from partial scans and dialog scans without swallowing standalone Enter', () => {
    const onScan = vi.fn();
    let active = true;
    attachHidScannerListener({ onScan, guardButton: () => true, accept: () => active });
    expect(scan('12', 100).end?.defaultPrevented).toBe(true);
    expect(press('Enter', 118).defaultPrevented).toBe(true);
    expect(press('Enter', 900).defaultPrevented).toBe(false);
    expect(scan('1-23456', 1000).keys[1]?.defaultPrevented).toBe(true);
    expect(onScan).toHaveBeenCalledOnce();
    active = false;
    expect(scan('6161100123456', 2000).end?.defaultPrevented).toBe(true);
    expect(onScan).toHaveBeenCalledOnce();
  });

  it('reads a whole scan on a slow page: the gaps are taken from the key time stamps (R3-M6)', () => {
    const onScan = vi.fn();
    attachHidScannerListener({ onScan });
    const { end } = scan('6161100123456', 5_000);
    expect(onScan).toHaveBeenCalledTimes(1);
    expect(onScan.mock.calls[0]?.[0]).toBe('6161100123456');
    expect(end?.defaultPrevented).toBe(true);
    expect(end?.propagationStopped).toBe(true);
  });

  it('keeps a scan off the screen after its first characters, and says which ones got through (R3-P2)', () => {
    const onScan = vi.fn();
    attachHidScannerListener({ onScan });
    const { keys } = scan('6161100123456', 5_000);
    expect(keys.map((k) => k.defaultPrevented)).toEqual([
      false,
      false,
      ...Array<boolean>(11).fill(true),
    ]);
    expect(onScan.mock.calls[0]?.[1]).toEqual({ typed: '61' });
  });

  it('leaves a person typing alone: no scan, nothing kept off the screen, Enter goes on', () => {
    const onScan = vi.fn();
    const onRelease = vi.fn();
    attachHidScannerListener({ onScan, onRelease });
    const keys = [...'6161100123456'].map((ch, i) => press(ch, 5_000 + i * 120));
    const enter = press('Enter', 5_000 + 13 * 120);
    expect(onScan).not.toHaveBeenCalled();
    expect(onRelease).not.toHaveBeenCalled();
    expect(keys.some((k) => k.defaultPrevented)).toBe(false);
    expect(enter.defaultPrevented).toBe(false);
  });

  it('gives back a short fast run before its Enter goes on to the field', () => {
    const onScan = vi.fn();
    const onRelease = vi.fn();
    attachHidScannerListener({ onScan, onRelease });
    const { end } = scan('pcm', 5_000);
    expect(onScan).not.toHaveBeenCalled();
    expect(onRelease).toHaveBeenCalledWith('m');
    expect(end?.defaultPrevented).toBe(false);
  });

  it('a run that is not a scan (isScan says no) is given back and its Enter goes on (R3-M6 2)', () => {
    const onScan = vi.fn();
    const onRelease = vi.fn();
    attachHidScannerListener({ onScan, onRelease, isScan: (p) => /\d/.test(p) });
    const { end } = scan('coartem', 5_000);
    expect(onScan).not.toHaveBeenCalled();
    expect(onRelease).toHaveBeenCalledWith('artem');
    expect(end?.defaultPrevented).toBe(false);
  });

  it('a scanner without Enter: the code is given back once no more keys come', () => {
    vi.useFakeTimers();
    const onScan = vi.fn();
    const onRelease = vi.fn();
    attachHidScannerListener({ onScan, onRelease });
    scan('6161100123456', 5_000, 0, false);
    expect(onRelease).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(onRelease).toHaveBeenCalledWith('61100123456');
    expect(onScan).not.toHaveBeenCalled();
  });

  it("an Enter handled after that give-back is still the scan's own Enter (its time stamp says so)", () => {
    vi.useFakeTimers();
    const onScan = vi.fn();
    const onRelease = vi.fn();
    attachHidScannerListener({ onScan, onRelease });
    scan('6161100123456', 5_000, 0, false);
    // The page was busy: the release ran before the Enter, pressed 4 ms after the last digit.
    vi.advanceTimersByTime(100);
    const enter = press('Enter', 5_000 + 13 * 4, { handleCostMs: 150 });
    expect(onScan).toHaveBeenCalledWith('6161100123456', { typed: '6161100123456' });
    expect(enter.defaultPrevented).toBe(true);
  });

  it('a pause in the middle ends the run and gives back what was kept off the screen', () => {
    const onScan = vi.fn();
    const onRelease = vi.fn();
    attachHidScannerListener({ onScan, onRelease });
    scan('616110', 5_000, 50, false);
    // 200 ms later (hardware time), the rest arrives as a run of its own
    scan('0123456', 5_200);
    expect(onRelease).toHaveBeenCalledWith('6110');
    expect(onScan).toHaveBeenCalledWith('0123456', { typed: '01' });
  });

  it('a capital letter (Shift first) does not break a GS1 scan; Ctrl+] is read as FNC1', () => {
    const onScan = vi.fn();
    attachHidScannerListener({ onScan });
    let t = 5_000;
    for (const ch of '010616110012345610') press(ch, (t += 4));
    press('Shift', (t += 4));
    press('L', (t += 4));
    press('O', (t += 4));
    press(']', (t += 4), { ctrl: true });
    for (const ch of '17281231') press(ch, (t += 4));
    press('Enter', (t += 4));
    expect(onScan.mock.calls[0]?.[0]).toBe(`010616110012345610LO${GS1_FNC1}17281231`);
  });

  it('leaves keys alone when they may not be read as a scan (a locked till, an open dialog)', () => {
    const onScan = vi.fn();
    attachHidScannerListener({ onScan, accept: () => false });
    // A page fast enough that the keys would read as a scan if they were looked at.
    const { keys, end } = scan('6161100123456', 5_000, 1);
    expect(onScan).not.toHaveBeenCalled();
    expect(keys.some((k) => k.defaultPrevented)).toBe(false);
    expect(end?.defaultPrevented).toBe(false);
  });

  it('gives back what it kept when reading stops in the middle of a run (a dialog opened)', () => {
    const onRelease = vi.fn();
    let open = true;
    attachHidScannerListener({ onScan: vi.fn(), onRelease, accept: () => open });
    scan('61611', 5_000, 0, false);
    open = false;
    press('0', 5_000 + 5 * 4);
    expect(onRelease).toHaveBeenCalledWith('611');
  });

  it('reads the FNC1 substitute setting once, not on every key (R3-N4)', () => {
    attachHidScannerListener({ onScan: vi.fn() });
    scan('6161100123456', 5_000);
    scan('6161100123463', 6_000);
    expect(storageReads).toBe(1);
  });
});
