import { createImage, type RasterImage } from './image.js';

/** Test helper: a white page with rows of black "text" bars (word-like blocks) and optional blue ink. */
export function makeTextPage(w = 600, h = 800): RasterImage {
  const img = createImage(w, h, [250, 249, 245]);
  const fillRect = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    rgb: [number, number, number],
  ) => {
    for (let y = Math.max(0, y0); y < Math.min(h, y1); y++) {
      for (let x = Math.max(0, x0); x < Math.min(w, x1); x++) {
        const i = (y * w + x) * 4;
        img.data[i] = rgb[0];
        img.data[i + 1] = rgb[1];
        img.data[i + 2] = rgb[2];
      }
    }
  };
  let seed = 7;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  for (let row = 0; row < 30; row++) {
    const y = 60 + row * 22;
    let x = 50;
    while (x < w - 70) {
      const len = 20 + Math.floor(rnd() * 50);
      fillRect(x, y, Math.min(w - 50, x + len), y + 9, [20, 20, 25]);
      x += len + 10;
    }
  }
  return img;
}

/** Test helper: draws a thick blue stroke (ballpoint-like, anti-aliased edge) as a horizontal bar. */
export function drawBlueStroke(img: RasterImage, x0: number, x1: number, y: number): void {
  for (let yy = y - 3; yy <= y + 3; yy++) {
    for (let x = x0; x < x1; x++) {
      const edge = Math.abs(yy - y) === 3;
      const i = (yy * img.width + x) * 4;
      if (edge) {
        img.data[i] = 150;
        img.data[i + 1] = 165;
        img.data[i + 2] = 225;
      } else {
        img.data[i] = 35;
        img.data[i + 1] = 60;
        img.data[i + 2] = 170;
      }
    }
  }
}
