import { describe, expect, it } from 'vitest';
import { hostProblem } from './host-guard.js';

describe('demo / real host guard', () => {
  it('a demo build refuses to run on the marketing site or the real app', () => {
    for (const h of [
      'dawatill.app',
      'www.dawatill.app',
      'app.dawatill.app',
      'APP.dawatill.app',
      'app.dawatill.app.',
    ]) {
      expect(hostProblem(true, h)).toMatch(/DEMO build/);
    }
  });
  it('a demo build runs on its own address, pages.dev previews and localhost', () => {
    for (const h of [
      'demo.dawatill.app',
      'dawatill-demo.pages.dev',
      'abc123.dawatill-demo.pages.dev',
      'localhost',
      '127.0.0.1',
    ]) {
      expect(hostProblem(true, h)).toBeNull();
    }
  });
  it('a non-demo build (production, staging, preview) refuses to run on the demo address', () => {
    expect(hostProblem(false, 'demo.dawatill.app')).toMatch(/DEMO build only/);
  });
  it('a non-demo build runs everywhere else, including the real app', () => {
    for (const h of [
      'app.dawatill.app',
      'dawatill.app',
      'localhost',
      'tauri.localhost',
      'pharmacy.pages.dev',
    ]) {
      expect(hostProblem(false, h)).toBeNull();
    }
  });
  it('a demo build refuses to run inside the desktop app, on any host; other builds are unaffected', () => {
    expect(hostProblem(true, 'tauri.localhost', true)).toMatch(/desktop app/);
    expect(hostProblem(true, 'demo.dawatill.app', true)).toMatch(/desktop app/);
    expect(hostProblem(false, 'tauri.localhost', true)).toBeNull();
  });
  it('a look-alike host is not confused with the real ones', () => {
    expect(hostProblem(true, 'notdawatill.app')).toBeNull();
    expect(hostProblem(true, 'demo.dawatill.app.evil.example')).toBeNull();
  });

  it('the same address written another way is still that address (T60)', () => {
    for (const h of [
      'app.dawatill.app..',
      ' App.DawaTill.App ',
      'app\u200b.dawatill.app', // an invisible character
      '\uff41\uff50\uff50.dawatill.app', // full-width letters
      'staging.dawatill.app',
      'reader.dawatill.app',
    ]) {
      expect(hostProblem(true, h), h).toMatch(/DEMO build/);
    }
    for (const h of ['DEMO.dawatill.app.', 'demo\u200d.dawatill.app', 'x.demo.dawatill.app']) {
      expect(hostProblem(false, h), h).toMatch(/DEMO build only/);
      expect(hostProblem(true, h), h).toBeNull();
    }
  });
  it('an address that only looks like ours runs neither build (T60)', () => {
    for (const h of [
      'd\u0430watill.app', // Cyrillic а, as typed
      'xn--dwatill-2fg.app', // the same, as the browser reports it
      'dawatiil.app',
      'dawat1ll.app',
      'demo.dawatlll.app',
      'app.d\u0430watill.app',
    ]) {
      expect(hostProblem(true, h), h).toMatch(/only looks like dawatill\.app/);
      expect(hostProblem(false, h), h).toMatch(/only looks like dawatill\.app/);
    }
  });
  it('ordinary addresses that share letters with ours are not look-alikes', () => {
    for (const h of ['dawatill-demo.pages.dev', 'notdawatill.app', 'dawatill.app.example']) {
      expect(hostProblem(false, h), h).toBeNull();
    }
  });
});
