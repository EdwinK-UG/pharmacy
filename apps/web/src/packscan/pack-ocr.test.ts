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
