import { describe, expect, it, vi } from 'vitest';
import type { OcrLine } from './pack-extract.js';
import { readPackPhoto } from './pack-ocr.js';

const line = (text: string, y = 0): OcrLine => ({
  text,
  confidence: 0.9,
  x: 10,
  y,
  width: 200,
  height: 20,
});
const file = new Blob(['x']);
const prepare = () => Promise.resolve(new Blob(['p']));
const GS = '\u001d';
const CODE = `]d201061611001234561728061510B24017${GS}21SN9`;

describe('readPackPhoto: the 2D code path', () => {
  it('a GS1 code leads the suggestions, the OCR reading stays as an alternative', async () => {
    const recognize = vi.fn(() => Promise.resolve([line('B.No. A1234  EXP 06/2027')]));
    const r = await readPackPhoto(file, recognize, () => Promise.resolve(CODE), prepare);
    expect(r.code).toMatchObject({ batchNo: 'B24017', expiryIso: '2028-06-15' });
    expect(r.fields.batch[0]).toMatchObject({ value: 'B24017', source: 'code_text' });
    expect(r.fields.expiry[0]).toMatchObject({ month: '2028-06', source: 'code_text' });
    expect(r.fields.batch.map((b) => b.value)).toContain('A1234');
  });

  it('a code that gives the expiry skips the second (contrast) pass', async () => {
    const recognize = vi.fn(() => Promise.resolve([line('PANADOL')])); // OCR reads no expiry
    await readPackPhoto(file, recognize, () => Promise.resolve(CODE), prepare);
    expect(recognize).toHaveBeenCalledTimes(1);
  });

  it('without a code and with no expiry read, the contrast pass runs', async () => {
    const recognize = vi.fn(() => Promise.resolve([line('PANADOL')]));
    await readPackPhoto(file, recognize, () => Promise.resolve(null), prepare);
    expect(recognize).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a URL', 'https://example.com/x'],
    ['a plain EAN-13', '6161100123456'],
    ['a GS1 string with no batch or expiry', '0106161100123456'],
  ])('%s gives no code suggestion', async (_n, text) => {
    const recognize = vi.fn(() => Promise.resolve([line('B.No. A1234  EXP 06/2027')]));
    const r = await readPackPhoto(file, recognize, () => Promise.resolve(text), prepare);
    expect(r.code).toBeNull();
    expect(r.fields.batch[0]?.source).not.toBe('code_text');
    expect(r.fields.expiry[0]?.month).toBe('2027-06');
  });

  it('a throwing decoder still returns the OCR reading', async () => {
    const recognize = vi.fn(() => Promise.resolve([line('B.No. A1234  EXP 06/2027')]));
    const r = await readPackPhoto(
      file,
      recognize,
      () => Promise.reject(new Error('wasm')),
      prepare,
    );
    expect(r.code).toBeNull();
    expect(r.fields.expiry[0]?.month).toBe('2027-06');
  });
});

describe('readPackPhoto: a photo turned on its side', () => {
  const tall = (t: string, i: number): OcrLine => ({
    text: t,
    confidence: 0.9,
    x: 10 + i * 30,
    y: 10,
    width: 14,
    height: 40,
  });
  const sideways = ['B', '.', 'N', 'o', 'E', 'X'].map(tall);
  // The blob type says how the image was prepared.
  const prepareTagged = (_img: Blob, mode: string) =>
    Promise.resolve(new Blob(['p'], { type: mode }));

  it('single-character tall tokens are recognised as sideways text', async () => {
    const { looksSideways } = await import('./pack-ocr.js');
    expect(looksSideways(sideways)).toBe(true);
    expect(looksSideways([line('B.No. A1234  EXP 06/2027')])).toBe(false);
    expect(looksSideways([])).toBe(true); // nothing read at all is also worth a turn
  });

  it('retries at 90 and 270 degrees when nothing parsed, and keeps the reading that parses', async () => {
    const seen: string[] = [];
    const recognize = vi.fn((img: Blob) => {
      seen.push(img.type);
      return Promise.resolve(
        img.type === 'rotate270' ? [line('B.No. A1234  EXP 06/2027')] : sideways,
      );
    });
    const r = await readPackPhoto(file, recognize, () => Promise.resolve(null), prepareTagged);
    expect(seen).toEqual(['plain', 'rotate90', 'rotate270']);
    expect(r.fields.batch[0]?.value).toBe('A1234');
    expect(r.fields.expiry[0]?.month).toBe('2027-06');
  });

  it('upright text that simply has no expiry is not turned', async () => {
    const seen: string[] = [];
    const recognize = vi.fn((img: Blob) => {
      seen.push(img.type);
      return Promise.resolve([line('PANADOL'), line('Paracetamol Tablets'), line('500 mg')]);
    });
    await readPackPhoto(file, recognize, () => Promise.resolve(null), prepareTagged);
    expect(seen).not.toContain('rotate90');
    expect(seen).toEqual(['plain', 'contrast']);
  });

  it('when neither turn parses, the contrast pass still runs', async () => {
    const seen: string[] = [];
    const recognize = vi.fn((img: Blob) => {
      seen.push(img.type);
      return Promise.resolve(sideways);
    });
    await readPackPhoto(file, recognize, () => Promise.resolve(null), prepareTagged);
    expect(seen).toEqual(['plain', 'rotate90', 'rotate270', 'contrast']);
  });

  it('a batch that only appears in a turned reading (no expiry beside it) is dropped', async () => {
    const recognize = vi.fn((img: Blob) =>
      Promise.resolve(img.type === 'rotate90' ? [line('B.No. A1234')] : sideways),
    );
    const r = await readPackPhoto(file, recognize, () => Promise.resolve(null), prepareTagged);
    expect(r.fields.batch).toEqual([]);
  });

  it('a turned reading with a batch AND an expiry keeps both', async () => {
    const recognize = vi.fn((img: Blob) =>
      Promise.resolve(img.type === 'rotate90' ? [line('B.No. A1234  EXP 06/2027')] : sideways),
    );
    const r = await readPackPhoto(file, recognize, () => Promise.resolve(null), prepareTagged);
    expect(r.fields.batch[0]?.value).toBe('A1234');
    expect(r.fields.expiry[0]?.month).toBe('2027-06');
  });
});

describe('readPackPhoto: cost and failures of the turned passes', () => {
  const tagged = (_img: Blob, mode: string) => Promise.resolve(new Blob(['p'], { type: mode }));

  it('a photo with no text at all stops after plain + two turns (no contrast pass)', async () => {
    const seen: string[] = [];
    const recognize = vi.fn((img: Blob) => {
      seen.push(img.type);
      return Promise.resolve([]);
    });
    await readPackPhoto(file, recognize, () => Promise.resolve(null), tagged);
    expect(seen).toEqual(['plain', 'rotate90', 'rotate270']);
  });

  it('a failing rotation falls through to the contrast pass instead of failing the read', async () => {
    const tall = ['B', '.', 'N', 'o'].map((t, i) => ({
      text: t,
      confidence: 0.9,
      x: i * 30,
      y: 0,
      width: 14,
      height: 40,
    }));
    const seen: string[] = [];
    const prepare = (_img: Blob, mode: string) =>
      mode.startsWith('rotate')
        ? Promise.reject(new Error('no OffscreenCanvas'))
        : Promise.resolve(new Blob(['p'], { type: mode }));
    const recognize = vi.fn((img: Blob) => {
      seen.push(img.type);
      return Promise.resolve(tall);
    });
    const r = await readPackPhoto(file, recognize, () => Promise.resolve(null), prepare);
    expect(r.fields.batch).toEqual([]);
    expect(seen).toEqual(['plain', 'contrast']);
  });
});
