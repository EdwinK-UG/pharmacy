import { describe, expect, it } from 'vitest';
import { parseLinkAddress, toB64u } from '@dawa/cloud-reading';
import { resolveLinkAddress } from './phone-client.js';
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
    // A desktop TEST build is told to use the staging app, which joins the staging relay.
    expect(phoneLinkBase('tauri://localhost', true, 'https://staging.dawatill.app')).toBe(
      'https://staging.dawatill.app',
    );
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

describe('the phone takes the session id and key out of the visible address', () => {
  const key = new Uint8Array(32).fill(7);
  const sid = 'A'.repeat(22);
  const store = () => {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
    };
  };
  const resolve = (
    loc: { search: string; hash: string },
    s: ReturnType<typeof store> | null,
    urls: string[],
  ) =>
    resolveLinkAddress(
      { ...loc, pathname: '/' },
      s,
      (u) => void urls.push(u),
      parseLinkAddress,
      toB64u,
    );

  it("reads the link, replaces the address, and a reload still works from this tab's storage", () => {
    const s = store();
    const urls: string[] = [];
    const first = resolve({ search: `?link=${sid}`, hash: `#${toB64u(key)}` }, s, urls);
    expect(first).toEqual({ sessionId: sid, key });
    expect(urls).toEqual(['/?link=start']);
    const reload = resolve({ search: '?link=start', hash: '' }, s, []);
    expect(reload).toEqual({ sessionId: sid, key });
  });

  it('with nothing stored (a fresh icon, a new tab) there is no link', () => {
    expect(resolve({ search: '?link=start', hash: '' }, store(), [])).toBeNull();
    expect(resolve({ search: '?link=start', hash: '' }, null, [])).toBeNull();
  });
});
