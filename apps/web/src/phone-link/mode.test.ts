import { describe, expect, it } from 'vitest';
import { createRepeatFilter } from './scan-feedback.js';
import { isPhoneLinkMode, LINK_MANIFEST, phoneLinkBase, swapToLinkManifest } from './mode.js';

describe('phone link mode is decided by the address alone', () => {
  it('only ?link= turns it on', () => {
    expect(isPhoneLinkMode('?link=abc')).toBe(true);
    expect(isPhoneLinkMode('?link=')).toBe(true);
    expect(isPhoneLinkMode('')).toBe(false);
    expect(isPhoneLinkMode('?count=phone')).toBe(false);
    expect(isPhoneLinkMode('?x=link')).toBe(false);
  });
  it('the QR address uses the real app address from the desktop shell', () => {
    expect(phoneLinkBase('https://app.dawatill.app/')).toBe('https://app.dawatill.app');
    expect(phoneLinkBase('tauri://localhost', true)).toBe('https://app.dawatill.app');
    expect(phoneLinkBase('http://tauri.localhost')).toBe('http://tauri.localhost');
    expect(phoneLinkBase('tauri://localhost')).toBe('https://app.dawatill.app');
  });
  it('swaps in the link manifest', () => {
    const link = { rel: 'manifest', href: '/manifest.webmanifest' } as unknown as HTMLLinkElement;
    swapToLinkManifest({
      querySelector: () => link,
      createElement: () => link,
      head: { appendChild: () => link } as unknown as HTMLHeadElement,
    });
    expect(link.href).toBe(LINK_MANIFEST);
  });
});

describe('continuous scanning ignores the same barcode while it stays in view', () => {
  it('counts a new code, a repeat soon after is ignored, the same code later counts again', () => {
    const isNew = createRepeatFilter(2500);
    expect(isNew('A', 0)).toBe(true);
    expect(isNew('A', 1000)).toBe(false);
    expect(isNew('A', 3000)).toBe(false); // still in view: the window slides with every sighting
    expect(isNew('B', 3100)).toBe(true);
    expect(isNew('A', 3200)).toBe(true);
    expect(isNew('A', 9000)).toBe(true);
  });
});
