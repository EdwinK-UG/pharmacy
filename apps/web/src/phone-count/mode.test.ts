import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isPhoneCountMode, phoneCountUrl } from './mode.js';

describe('which mode a page load is', () => {
  it('only ?count=phone is the counting mode', () => {
    expect(isPhoneCountMode('?count=phone')).toBe(true);
    expect(isPhoneCountMode('?a=1&count=phone')).toBe(true);
    for (const s of ['', '?count=1', '?count=', '?counting=phone', '?x=count=phone']) {
      expect(isPhoneCountMode(s)).toBe(false);
    }
  });

  it('the link a phone opens is the app address, or the real address when the desktop shell makes the pack', () => {
    expect(phoneCountUrl('https://app.dawatill.app')).toBe('https://app.dawatill.app/?count=phone');
    expect(phoneCountUrl('https://staging.example.pages.dev/')).toBe(
      'https://staging.example.pages.dev/?count=phone',
    );
    expect(phoneCountUrl('http://127.0.0.1:4173')).toBe('http://127.0.0.1:4173/?count=phone');
    expect(phoneCountUrl('tauri://localhost', true)).toBe('https://app.dawatill.app/?count=phone');
    expect(phoneCountUrl('http://tauri.localhost', true)).toBe(
      'https://app.dawatill.app/?count=phone',
    );
    expect(phoneCountUrl('tauri://localhost')).toBe('https://app.dawatill.app/?count=phone');
  });

  it('main.tsx decides the mode before the licence gate and the app can start', () => {
    const main = readFileSync(new URL('../main.tsx', import.meta.url), 'utf8');
    const phone = main.indexOf('isPhoneCountMode(window.location.search)');
    const app = main.indexOf('<App />');
    expect(phone).toBeGreaterThan(0);
    expect(phone).toBeLessThan(app);
    // The phone branch renders the counting app and nothing else of the product.
    const branch = main.slice(phone, app);
    expect(branch).toContain('<PhoneCountApp />');
    expect(branch).toContain('swapToCountManifest(document)');
    expect(branch).not.toMatch(/<App\b|LicenceGate|LicenceProvider|AuthProvider/);
  });
});
