import { describe, expect, it, vi } from 'vitest';
import { describeSaved, isSavedKind, saveFile, type SaveEnv } from './save-file.js';

function env(over: Partial<SaveEnv> = {}): SaveEnv & { download: ReturnType<typeof vi.fn> } {
  return {
    invoke: null,
    isDesktop: false,
    download: vi.fn(),
    ...over,
  } as SaveEnv & { download: ReturnType<typeof vi.fn> };
}

describe('saving a produced file (final review B, MUST 2)', () => {
  it('in the desktop app the shell writes the bytes and reports the path; no browser download', async () => {
    const invoke = vi.fn().mockResolvedValue('C:\\Users\\Pharm\\Downloads\\DawaTill\\report.xlsx');
    const e = env({ invoke, isDesktop: true });
    const bytes = new Uint8Array([0x50, 0x4b, 3, 4]);
    const saved = await saveFile('Sales by day.xlsx', bytes, 'application/octet-stream', e);
    expect(invoke).toHaveBeenCalledWith('save_download', bytes, {
      headers: { 'x-file-name': 'Sales%20by%20day.xlsx' },
    });
    expect(saved).toEqual({
      fileName: 'Sales by day.xlsx',
      savedTo: 'C:\\Users\\Pharm\\Downloads\\DawaTill\\report.xlsx',
    });
    expect(e.download).not.toHaveBeenCalled();
    expect(describeSaved(saved)).toBe(
      'Sales by day.xlsx (saved to C:\\Users\\Pharm\\Downloads\\DawaTill\\report.xlsx)',
    );
  });

  it('text is sent as UTF-8 bytes, and a name with other scripts survives the header', async () => {
    const invoke = vi.fn().mockResolvedValue('D:\\x\\caf.json');
    await saveFile('café.json', '{"a":"é"}', 'application/json', env({ invoke, isDesktop: true }));
    const [, sent, options] = invoke.mock.calls[0] as [
      string,
      Uint8Array,
      { headers: Record<string, string> },
    ];
    expect(new TextDecoder().decode(sent)).toBe('{"a":"é"}');
    expect(decodeURIComponent(options.headers['x-file-name'] ?? '')).toBe('café.json');
    expect(options.headers['x-file-name']).toMatch(/^[\x20-\x7e]+$/); // header-safe ASCII
  });

  it('in a browser it is a normal download', async () => {
    const e = env();
    const saved = await saveFile('capture-INV-1.json', '{}', 'application/json', e);
    expect(e.download).toHaveBeenCalledTimes(1);
    expect(e.download.mock.calls[0]?.[0]).toBe('capture-INV-1.json');
    expect(saved.savedTo).toBeNull();
    expect(describeSaved(saved)).toBe('capture-INV-1.json');
  });

  it('when the shell cannot write the file, the owner still gets it through the browser', async () => {
    const invoke = vi.fn().mockRejectedValue('This computer has no Downloads folder');
    const e = env({ invoke, isDesktop: true });
    const saved = await saveFile('x.dawabak', new Uint8Array([1]), 'application/octet-stream', e);
    expect(e.download).toHaveBeenCalledTimes(1);
    expect(saved.savedTo).toBeNull();
    expect(saved.fallbackReason).toBe('This computer has no Downloads folder');
    expect(describeSaved(saved)).toContain('This computer has no Downloads folder');
    expect(describeSaved(saved)).toContain('downloaded by the browser instead');
  });

  it('an old shell without the command also falls back', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    const e = env({ invoke, isDesktop: true });
    await saveFile('y.json', '{}', 'application/json', e);
    expect(e.download).toHaveBeenCalledTimes(1);
  });

  it('the desktop app saves only the kinds of file it makes, never through the fallback either', async () => {
    const invoke = vi.fn();
    const download = vi.fn();
    const e = env({ invoke, isDesktop: true, download });
    await expect(saveFile('setup.exe', 'MZ', 'application/octet-stream', e)).rejects.toThrow(
      'does not save this kind of file',
    );
    expect(invoke).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(isSavedKind('Report.PDF')).toBe(true);
    expect(isSavedKind('count.dawapack.json')).toBe(true);
    expect(isSavedKind('x.pdf.exe')).toBe(false);
    expect(isSavedKind('README')).toBe(false);
  });
});
