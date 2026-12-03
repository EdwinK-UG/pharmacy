import { describe, expect, it } from 'vitest';
import { createImage, rotateQuarterTurns, type RasterImage } from './image.js';
import { candidateTurns, looksUpright, orientationStats } from './orientation.js';
import {
  READER_FLAGS_NONE,
  readPhotoPages,
  type OcrBoxItem,
  type OcrEngine,
  type RasterCodec,
} from './photo-reader.js';
import type { PositionedTextToken } from './types.js';

const tk = (text: string, w: number, h: number, c = 0.95): PositionedTextToken => ({
  text,
  x: 0,
  y: 0,
  width: w,
  height: h,
  confidence: c,
});
const upright = Array.from({ length: 40 }, (_, i) => tk(`ITEM${String(i)}`, 120, 24));
const sideways = Array.from({ length: 290 }, () => tk('a', 7, 24, 0.55));

describe('orientationStats', () => {
  it('reads upright text as upright, sideways and empty pages as not', () => {
    expect(looksUpright(orientationStats(upright))).toBe(true);
    const s = orientationStats(sideways);
    expect(s.medianAspect).toBeLessThan(0.5);
    expect(looksUpright(s)).toBe(false);
    expect(orientationStats([]).score).toBe(0);
    expect(orientationStats(upright).score).toBeGreaterThan(orientationStats(sideways).score * 3);
  });
  it('tries 90 and 270 for tall thin boxes, 180 for wide boxes that read badly', () => {
    expect(candidateTurns(orientationStats(sideways))).toEqual([1, 3]);
    expect(
      candidateTurns(orientationStats(upright.map((t) => ({ ...t, confidence: 0.5 })))),
    ).toEqual([2]);
    expect(candidateTurns(orientationStats([]))).toEqual([1, 2, 3]);
  });
});

describe('rotateQuarterTurns', () => {
  const base = (): RasterImage => {
    const img = createImage(3, 2, [0, 0, 0]);
    img.data[0] = 255; // top-left pixel red
    return img;
  };
  const redAt = (img: RasterImage): [number, number] => {
    for (let i = 0; i < img.width * img.height; i++)
      if (img.data[i * 4] === 255) return [i % img.width, Math.floor(i / img.width)];
    return [-1, -1];
  };
  it('moves the top-left corner clockwise', () => {
    expect(redAt(rotateQuarterTurns(base(), 1))).toEqual([1, 0]); // 2x3: top-right
    expect(redAt(rotateQuarterTurns(base(), 2))).toEqual([2, 1]); // bottom-right
    expect(redAt(rotateQuarterTurns(base(), 3))).toEqual([0, 2]); // bottom-left
    const r = rotateQuarterTurns(base(), 1);
    expect([r.width, r.height]).toEqual([2, 3]);
  });
  it('four turns are the identity, and zero returns the same object', () => {
    const b = base();
    expect(rotateQuarterTurns(b, 0)).toBe(b);
    expect(Array.from(rotateQuarterTurns(rotateQuarterTurns(b, 2), 2).data)).toEqual(
      Array.from(b.data),
    );
  });
});

// A fake codec/engine pair: the "photo" is a portrait image whose red top-left pixel marks upright.
function encodeFake(img: RasterImage): Blob {
  let rx = -1;
  let ry = -1;
  for (let i = 0; i < img.width * img.height; i++) {
    if (img.data[i * 4] === 255) {
      rx = i % img.width;
      ry = Math.floor(i / img.width);
    }
  }
  return new Blob([
    JSON.stringify({ w: img.width, h: img.height, rx, ry, d: Array.from(img.data) }),
  ]);
}
const codec: RasterCodec = {
  async decode(blob) {
    const o = JSON.parse(await blob.text()) as { w: number; h: number; d: number[] };
    return { width: o.w, height: o.h, data: new Uint8ClampedArray(o.d) };
  },
  encode: (img) => Promise.resolve(encodeFake(img)),
};
const items = (toks: PositionedTextToken[]): OcrBoxItem[] =>
  toks.map((t) => ({
    text: t.text,
    confidence: t.confidence ?? 0.9,
    box: [
      [0, 0],
      [t.width ?? 10, t.height ?? 10],
    ],
  }));
let ocrCalls = 0;
const engine: OcrEngine = {
  async predict(blob) {
    ocrCalls++;
    const o = JSON.parse(await blob.text()) as { w: number; h: number; rx: number; ry: number };
    if (o.w > o.h) return [{ items: items(sideways) }];
    if (o.rx === 0 && o.ry === 0) return [{ items: items(upright) }];
    return [{ items: items(upright.map((t) => ({ ...t, text: 'xq', confidence: 0.5 }))) }];
  },
};
function photo(turnsStored: number): Blob {
  const base = createImage(20, 40, [0, 0, 0]);
  base.data[0] = 255;
  return encodeFake(rotateQuarterTurns(base, turnsStored));
}

describe('readPhotoPages orientation', () => {
  it('leaves an upright photo alone: one OCR pass, no probes', async () => {
    ocrCalls = 0;
    const [p] = await readPhotoPages([photo(0)], engine, { flags: READER_FLAGS_NONE, codec });
    expect(p?.preprocess.rotationDeg).toBe(0);
    expect(p?.preprocess.orientationProbes).toBe(0);
    expect(ocrCalls).toBe(1);
  });
  it.each([
    [1, 270],
    [2, 180],
    [3, 90],
  ])(
    'turns a photo stored %i quarter-turns clockwise back upright (%i degrees)',
    async (stored, fix) => {
      const [p] = await readPhotoPages([photo(stored)], engine, {
        flags: READER_FLAGS_NONE,
        codec,
      });
      expect(p?.preprocess.rotationDeg).toBe(fix);
      expect(p?.preprocess.orientationProbes).toBeGreaterThan(0);
      expect(p?.tokens).toHaveLength(upright.length); // read again, upright
      expect(p?.timings.orientationMs).toBeGreaterThanOrEqual(0);
    },
  );
  it('a landscape photo skips the wasted full pass: at most 2 probes, then one upright pass', async () => {
    ocrCalls = 0;
    const [p] = await readPhotoPages([photo(1)], engine, { flags: READER_FLAGS_NONE, codec });
    expect(p?.preprocess.rotationDeg).toBe(270);
    expect(ocrCalls).toBe(3); // 90 (wrong) + 270 (reads well) + the full pass
    ocrCalls = 0;
    await readPhotoPages([photo(3)], engine, { flags: READER_FLAGS_NONE, codec });
    expect(ocrCalls).toBe(2); // 90 reads well at once + the full pass
  });

  it('a second photo turned the same way costs one probe, not a wasted full pass', async () => {
    ocrCalls = 0;
    const pages = await readPhotoPages([photo(1), photo(1)], engine, {
      flags: READER_FLAGS_NONE,
      codec,
    });
    expect(pages.map((p) => p.preprocess.rotationDeg)).toEqual([270, 270]);
    expect(ocrCalls).toBe(3 + 2); // first: 2 probes + pass; second: hinted probe + pass
    // an upright photo after a rotated one is still left alone
    const after = await readPhotoPages([photo(1), photo(0)], engine, {
      flags: READER_FLAGS_NONE,
      codec,
    });
    expect(after[1]?.preprocess.rotationDeg).toBe(0);
  });

  it('an upright photo after an upside-down one is not turned', async () => {
    const pages = await readPhotoPages([photo(2), photo(0)], engine, {
      flags: READER_FLAGS_NONE,
      codec,
    });
    expect(pages.map((p) => p.preprocess.rotationDeg)).toEqual([180, 0]);
  });

  it('keeps the page as stored when no orientation reads better', async () => {
    const blank: OcrEngine = { predict: () => Promise.resolve([{ items: [] }]) };
    const [p] = await readPhotoPages([photo(1)], blank, { flags: READER_FLAGS_NONE, codec });
    expect(p?.preprocess.rotationDeg).toBe(0);
  });
});

describe('upright page photographed in landscape (review of #50)', () => {
  // The photo is stored as is (landscape pixels, red marker top-left) and its text is upright.
  // Any rotation makes the text sideways: PaddleOCR still reads it with good confidence, but in tall
  // thin boxes. The reader must NOT turn such a page.
  const landscapeEngine: OcrEngine = {
    async predict(blob) {
      const o = JSON.parse(await blob.text()) as { w: number; h: number; rx: number; ry: number };
      if (o.w > o.h && o.rx === 0 && o.ry === 0) return [{ items: items(upright) }];
      return [{ items: items(Array.from({ length: 60 }, () => tk('word', 8, 30, 0.93))) }];
    },
  };
  const landscapePhoto = (): Blob => {
    const base = createImage(40, 20, [0, 0, 0]);
    base.data[0] = 255;
    return encodeFake(base);
  };
  it('keeps rotation 0 and reads the page as stored', async () => {
    const [p] = await readPhotoPages([landscapePhoto()], landscapeEngine, {
      flags: READER_FLAGS_NONE,
      codec,
    });
    expect(p?.preprocess.rotationDeg).toBe(0);
    expect(p?.tokens).toHaveLength(upright.length);
  });
});

describe('orientation timing', () => {
  it('counts the wasted first full pass in orientationMs, not in ocrMs', async () => {
    const slow: OcrEngine = {
      async predict(blob) {
        await new Promise((r) => setTimeout(r, 25));
        return engine.predict(blob);
      },
    };
    const [p] = await readPhotoPages([photo(2)], slow, { flags: READER_FLAGS_NONE, codec });
    expect(p?.preprocess.rotationDeg).toBe(180);
    // first full pass (25) + one probe (25) are the check's price; the final read is ocrMs
    expect(p?.timings.orientationMs).toBeGreaterThanOrEqual(45);
    expect(p?.timings.ocrMs).toBeLessThan(p?.timings.orientationMs ?? 0);
  });
  it('a failing probe never turns the page and never throws', async () => {
    let n = 0;
    const flaky: OcrEngine = {
      predict(blob) {
        n++;
        if (n > 1) return Promise.reject(new Error('boom'));
        return engine.predict(blob);
      },
    };
    const [p] = await readPhotoPages([photo(2)], flaky, { flags: READER_FLAGS_NONE, codec });
    expect(p?.preprocess.rotationDeg).toBe(0);
  });
});

describe('orientation probes are not repeated, and compare like with like (follow-up)', () => {
  it('a landscape page no probe accepts reuses the 90/270 probes in the portrait check', async () => {
    // Landscape photo whose every orientation reads badly: 90, 270 (landscape probes), then the full
    // pass, then probe 0 (baseline); 90 and 270 are NOT probed again; 180 is probed once.
    ocrCalls = 0;
    const bad: OcrEngine = {
      predict: () => {
        ocrCalls++;
        return Promise.resolve([{ items: items(sideways) }]);
      },
    };
    const [p] = await readPhotoPages([photo(1)], bad, { flags: READER_FLAGS_NONE, codec });
    expect(p?.preprocess.rotationDeg).toBe(0);
    expect(ocrCalls).toBe(2 + 1 + 1 + 0); // 90, 270, full pass, probe 0 (90 and 270 reused)
    expect(p?.preprocess.orientationProbes).toBe(3);
  });
});

describe('upside-down text with wide boxes and middling confidence (private-run finding)', () => {
  const tkn = (text: string, c: number): PositionedTextToken => ({
    text,
    x: 0,
    y: 0,
    width: 130,
    height: 26,
    confidence: c,
  });
  const real = [
    ...['Description', 'Quantity', 'Batch', 'Expiry', 'Rate', 'Amount'].map((w) => tkn(w, 0.8)),
    ...Array.from({ length: 30 }, (_, i) => tkn(`ZEDOCEF ${String(i)}`, 0.8)),
  ];
  const garbage = [
    ...['87-AeW-TE', 'yJnaMhoa', 'ydAtW', 'eJaA', 'tnuomA', 'nOitpircseD'].map((w) => tkn(w, 0.76)),
    ...Array.from({ length: 30 }, (_, i) => tkn(`oLeDcEf ${String(i)}`, 0.76)),
  ];
  it('reads the keywords as upright even at 0.8 mean confidence, and the garbage as not', () => {
    expect(looksUpright(orientationStats(real))).toBe(true);
    expect(looksUpright(orientationStats(garbage))).toBe(false);
  });
  it('scores real text well above mixed-case gibberish of almost the same confidence', () => {
    expect(orientationStats(real).score).toBeGreaterThan(orientationStats(garbage).score * 1.5);
  });
  it('a portrait page that reads upside down is turned 180 (fake engine: wide boxes, mid confidence)', async () => {
    const eng: OcrEngine = {
      async predict(blob) {
        const o = JSON.parse(await blob.text()) as { w: number; h: number; rx: number; ry: number };
        const upsideDown = !(o.w < o.h && o.rx === 0 && o.ry === 0);
        return [{ items: items(upsideDown ? garbage : real) }];
      },
    };
    const [p] = await readPhotoPages([photo(2)], eng, { flags: READER_FLAGS_NONE, codec });
    expect(p?.preprocess.rotationDeg).toBe(180);
  });
  it('a page that already reads upright at mid confidence costs no probe', async () => {
    const eng: OcrEngine = { predict: () => Promise.resolve([{ items: items(real) }]) };
    const [p] = await readPhotoPages([photo(0)], eng, { flags: READER_FLAGS_NONE, codec });
    expect(p?.preprocess.orientationProbes).toBe(0);
  });
});

describe('one decode per page, and big photos are scaled down for the OCR', () => {
  let decodes = 0;
  let lastEncoded: { w: number; h: number } | null = null;
  const bigCodec = (source: { w: number; h: number } | null): RasterCodec => ({
    async decode(blob) {
      decodes++;
      const o = JSON.parse(await blob.text()) as { w: number; h: number; d: number[] };
      return {
        width: o.w,
        height: o.h,
        data: new Uint8ClampedArray(o.d),
        ...(source ? { sourceWidth: source.w, sourceHeight: source.h } : {}),
      };
    },
    encode(img) {
      lastEncoded = { w: img.width, h: img.height };
      return Promise.resolve(encodeFake(img));
    },
  });
  const okEngine: OcrEngine = { predict: () => Promise.resolve([{ items: items(upright) }]) };

  it('an upright photo no larger than the OCR needs goes to the OCR untouched, decoded once', async () => {
    decodes = 0;
    lastEncoded = null;
    const file = photo(0);
    let seen: Blob | null = null;
    const spy: OcrEngine = {
      predict(b) {
        seen = b;
        return okEngine.predict(b);
      },
    };
    await readPhotoPages([file], spy, { flags: READER_FLAGS_NONE, codec: bigCodec(null) });
    expect(decodes).toBe(1);
    expect(seen).toBe(file);
    expect(lastEncoded).toBeNull();
  });

  it('a photo larger than the cap is re-encoded at the cap for the OCR (decoded once)', async () => {
    decodes = 0;
    lastEncoded = null;
    const file = photo(0);
    let seen: Blob | null = null;
    const spy: OcrEngine = {
      predict(b) {
        seen = b;
        return okEngine.predict(b);
      },
    };
    await readPhotoPages([file], spy, {
      flags: READER_FLAGS_NONE,
      codec: bigCodec({ w: 4000, h: 8000 }),
    });
    expect(decodes).toBe(1);
    expect(seen).not.toBe(file);
    expect(lastEncoded).not.toBeNull();
  });
});
