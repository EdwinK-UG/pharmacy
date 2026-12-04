import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { extractPackFields, type OcrLine } from './pack-extract.js';

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-03T08:00:00Z'));
});
afterAll(() => vi.useRealTimers());

/** Small deterministic PRNG so the layouts are the same on every run. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const H = 20;
const box = (text: string, x: number, y: number, w = 60): OcrLine => ({
  text,
  confidence: 0.9,
  x,
  y,
  width: w,
  height: H,
});

describe('layout fuzz: no sure/medium expiry chip is later than printed', () => {
  it('EXP in four forms with a second row of anything, at varied pitch, gap, width and tilt', () => {
    const r = rng(12345);
    const pick = <T>(a: readonly T[]): T => a[Math.floor(r() * a.length)] as T;
    const bad: string[] = [];
    const printedYear = 2026;
    const printed = { MAY: '2026-05', JUN: '2026-06', OCT: '2026-10', DEC: '2026-12' };
    const secondRows: Array<(x: number, y: number, lw: number, g: number) => OcrLine[]> = [
      (x, y, lw, g) => [box('MFG:', x, y, lw), box('2024', x + lw + g, y)],
      (x, y, lw, g) => [box('MFG. DATE:', x, y, lw), box('15/06/2024', x + lw + g, y)],
      (x, y, lw, g) => [box('MANUFACTURED:', x, y, lw), box('JUN 24', x + lw + g, y)],
      (x, y, lw, g) => [box('B.NO.:', x, y, lw), box('2031', x + lw + g, y)],
      (x, y, lw, g) => [box('LOT:', x, y, lw), box('28', x + lw + g, y)],
      (x, y) => [box('28 TABLETS', x, y)],
      (x, y) => [box('2028', x, y)],
      (x, y) => [box('30', x, y)],
      (x, y) => [box('500 MG', x, y)],
      () => [],
    ];
    for (let n = 0; n < 6000; n++) {
      const mon = pick(['MAY', 'JUN', 'OCT', 'DEC'] as const);
      const day = pick([3, 7, 15, 26, 30]);
      const form = pick(['my', 'd4', 'd2', 'label'] as const);
      const tilt = pick([0, 0, 0.06, -0.06]);
      const gapX = pick([5, 20, 45, 90]);
      const pitch = pick([1.0, 1.2, 1.5, 2.0, 2.5]);
      const lw = pick([40, 80, 120]);
      const yy = String(printedYear).slice(2);
      const boxes: OcrLine[] = [];
      let printedIso = `${String(printedYear)}-${printed[mon].slice(5)}`;
      if (form === 'my') {
        boxes.push(box(`EXP: ${mon} ${yy}`, 0, 100, 110));
        printedIso += '-31';
      } else if (form === 'd4') {
        boxes.push(box(`EXP: ${mon} ${String(day)}`, 0, 100, 100));
        boxes.push(box(String(printedYear), 100 + gapX, 100 + tilt * (100 + gapX), 50));
        printedIso += `-${String(day).padStart(2, '0')}`;
      } else if (form === 'd2') {
        boxes.push(box(`EXP: ${mon} ${String(day)},`, 0, 100, 105));
        boxes.push(box(yy, 105 + gapX, 100 + tilt * (105 + gapX), 30));
        printedIso += `-${String(day).padStart(2, '0')}`;
      } else {
        boxes.push(box('EXP:', 0, 100, 40));
        boxes.push(box(`${mon} ${yy}`, 40 + gapX, 100, 70));
        printedIso += '-31';
      }
      const sign = pick([1, -1]);
      const row2 = pick(secondRows)(pick([0, 30, 120]), 100 + sign * H * pitch, lw, gapX);
      boxes.push(...row2);
      const res = extractPackFields(boxes);
      for (const e of res.expiry) {
        // Compared by month: a month-only reading ends at the month end, which is how MM/YYYY is read.
        if (e.confidence >= 0.45 && e.month > printedIso.slice(0, 7))
          bad.push(
            `${JSON.stringify(boxes.map((b) => [b.text, b.x, b.y]))} -> ${e.iso} (printed ${printedIso})`,
          );
      }
    }
    if (bad.length) console.log(bad.slice(0, 12).join('\n'));
    expect(bad.length).toBe(0);
  }, 120_000);
});
