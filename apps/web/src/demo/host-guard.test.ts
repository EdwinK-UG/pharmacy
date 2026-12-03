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
});
