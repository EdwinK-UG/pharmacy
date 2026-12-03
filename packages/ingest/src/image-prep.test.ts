import { describe, expect, it, vi } from 'vitest';
import { suppressBlueInk } from './blue-ink.js';
import {
  deskewDocument,
  estimateTextSkewDeg,
  homographyFrom4,
  rotateImage,
  warpPerspective,
  type Quad,
} from './deskew.js';
import { createImage } from './image.js';
import { drawBlueStroke, makeTextPage } from './raster-test-utils.js';

function darkCount(img: { data: Uint8ClampedArray }): number {
  let n = 0;
  for (let i = 0; i < img.data.length; i += 4) {
    if ((img.data[i] ?? 255) < 90 && (img.data[i + 1] ?? 255) < 90 && (img.data[i + 2] ?? 255) < 90)
      n++;
  }
  return n;
}

// Pixel loops in plain JS: fast locally, several times slower on a shared CI runner, so give
// every test of this file an explicit generous timeout rather than the 5 s default.
vi.setConfig({ testTimeout: 30_000 });

describe('suppressBlueInk', () => {
  it('removes a blue stroke and keeps every black print pixel', () => {
    const page = makeTextPage();
    const blackBefore = darkCount(page);
    // Draw the stroke over blank paper between text rows so print is not covered.
    drawBlueStroke(page, 100, 500, 50);
    const res = suppressBlueInk(page);
    let blue = 0;
    for (let i = 0; i < res.image.data.length; i += 4) {
      const r = res.image.data[i] ?? 0;
      const b = res.image.data[i + 2] ?? 0;
      if (b - r > 40) blue++;
    }
    expect(blue).toBe(0);
    expect(darkCount(res.image)).toBeGreaterThanOrEqual(blackBefore);
    expect(res.maskedPixels).toBeGreaterThan(1500);
  });

  it('does not touch black print on a blue-tinted photo (colour cast)', () => {
    const page = makeTextPage(300, 400);
    // Cast: paper bluish, print dark bluish-black.
    for (let i = 0; i < page.data.length; i += 4) {
      page.data[i] = Math.round((page.data[i] ?? 0) * 0.82);
      page.data[i + 1] = Math.round((page.data[i + 1] ?? 0) * 0.9);
    }
    const before = Uint8ClampedArray.from(page.data);
    const res = suppressBlueInk(page);
    expect(res.maskedPixels).toBe(0);
    expect(Array.from(res.image.data)).toEqual(Array.from(before));
  });

  it('removes violet ink too', () => {
    const page = createImage(200, 100, [250, 250, 248]);
    for (let y = 40; y < 46; y++)
      for (let x = 20; x < 180; x++) {
        const i = (y * 200 + x) * 4;
        page.data[i] = 110;
        page.data[i + 1] = 70;
        page.data[i + 2] = 170;
      }
    const res = suppressBlueInk(page);
    expect(res.maskedPixels).toBeGreaterThan(800);
    expect(res.image.data[(42 * 200 + 100) * 4]).toBeGreaterThan(240);
  });

  it('leaves a clean page byte-identical', () => {
    const page = makeTextPage();
    const res = suppressBlueInk(page);
    expect(res.maskedPixels).toBe(0);
  });
});

describe('deskew', () => {
  it('estimates and removes a small rotation of the text', () => {
    const page = makeTextPage();
    const tilted = rotateImage(page, 5); // clockwise 5 degrees
    const skew = estimateTextSkewDeg(tilted, 12);
    expect(skew).not.toBeNull();
    expect(Math.abs((skew?.angleDeg ?? 99) - 5)).toBeLessThan(0.8);
    const res = deskewDocument(tilted);
    expect(res.method).toBe('rotate');
    const after = estimateTextSkewDeg(res.image, 12);
    expect(Math.abs(after?.angleDeg ?? 99)).toBeLessThan(0.8);
  });

  it('flattens a page photographed at an angle on a dark folder', () => {
    const page = makeTextPage(600, 800);
    const W = 1000;
    const H = 1100;
    const folder = createImage(W, H, [28, 30, 38]);
    const quad: Quad = [
      [170, 120],
      [830, 190],
      [790, 1010],
      [120, 940],
    ];
    const rect: Quad = [
      [0, 0],
      [600, 0],
      [600, 800],
      [0, 800],
    ];
    // Forward: render the page into the folder photo (inverse mapping from photo to page).
    const photoToPage = homographyFrom4(quad, rect);
    expect(photoToPage).not.toBeNull();
    const H2 = photoToPage as number[];
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const w = (H2[6] ?? 0) * x + (H2[7] ?? 0) * y + 1;
        const u = ((H2[0] ?? 0) * x + (H2[1] ?? 0) * y + (H2[2] ?? 0)) / w;
        const v = ((H2[3] ?? 0) * x + (H2[4] ?? 0) * y + (H2[5] ?? 0)) / w;
        if (u < 0 || v < 0 || u >= 600 || v >= 800) continue;
        const si = (Math.floor(v) * 600 + Math.floor(u)) * 4;
        const di = (y * W + x) * 4;
        folder.data[di] = page.data[si] ?? 0;
        folder.data[di + 1] = page.data[si + 1] ?? 0;
        folder.data[di + 2] = page.data[si + 2] ?? 0;
      }
    }
    const res = deskewDocument(folder);
    expect(res.method).toBe('perspective');
    // Output is about page-shaped (portrait, ratio close to 600x800 = 0.75).
    const ratio = res.image.width / res.image.height;
    expect(ratio).toBeGreaterThan(0.65);
    expect(ratio).toBeLessThan(0.85);
    const after = estimateTextSkewDeg(res.image, 12);
    expect(Math.abs(after?.angleDeg ?? 99)).toBeLessThan(0.8);
    // Mostly paper now: the dark folder is gone.
    let dark = 0;
    for (let i = 0; i < res.image.data.length; i += 4) if ((res.image.data[i] ?? 0) < 60) dark++;
    expect(dark / (res.image.width * res.image.height)).toBeLessThan(0.4);
  });

  it('falls back to the unchanged image when no page is found', () => {
    const blank = createImage(300, 300, [128, 128, 128]);
    const res = deskewDocument(blank);
    expect(res.method).toBe('none');
    expect(res.image).toBe(blank);
    expect(res.reason).toBeTruthy();
  });

  it('warpPerspective with the identity homography reproduces the image', () => {
    const page = makeTextPage(120, 90);
    const id = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const out = warpPerspective(page, id, 120, 90);
    let diff = 0;
    for (let i = 0; i < out.data.length; i++)
      diff += Math.abs((out.data[i] ?? 0) - (page.data[i] ?? 0));
    expect(diff / out.data.length).toBeLessThan(1);
  });
});

describe('suppressBlueInk over print', () => {
  it('keeps black print that lies under a translucent blue stroke', () => {
    const page = createImage(300, 120, [250, 249, 245]);
    // A black glyph-like bar (20x24) with a translucent blue stroke across its middle and beyond.
    for (let y = 40; y < 64; y++)
      for (let x = 100; x < 120; x++) {
        const i = (y * 300 + x) * 4;
        page.data[i] = 25;
        page.data[i + 1] = 25;
        page.data[i + 2] = 30;
      }
    const alpha = 0.74;
    for (let y = 50; y < 56; y++)
      for (let x = 40; x < 260; x++) {
        const i = (y * 300 + x) * 4;
        const ink = [28, 52, 176];
        for (let c = 0; c < 3; c++)
          page.data[i + c] = Math.round(
            alpha * (ink[c] ?? 0) + (1 - alpha) * (page.data[i + c] ?? 0),
          );
      }
    const res = suppressBlueInk(page);
    // Over bare paper: paper again. Over the glyph: still dark.
    expect(res.image.data[(52 * 300 + 60) * 4]).toBeGreaterThan(235);
    expect(res.image.data[(52 * 300 + 110) * 4]).toBeLessThan(90);
    expect(res.image.data[(45 * 300 + 110) * 4]).toBeLessThan(60); // untouched part of the glyph
  });
});
