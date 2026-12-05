import { describe, expect, it } from 'vitest';
import { holdPageAwake, movedNetwork } from './hub-guard.js';

describe('the hub PC page keeps serving (ADR-027 §2a)', () => {
  it('another gateway is another network; unknown on either side never is', async () => {
    const on = (id: string | null) => ({ networkIdentity: () => Promise.resolve(id) });
    const started = 'gw 192.168.1.1 aa:bb:cc:dd:ee:ff';
    expect(await movedNetwork(on(started), started)).toBe(false);
    // The gateway's hardware address unknown on one side (a hotspot hiding it, a lookup that
    // missed it): the address alone decides.
    expect(await movedNetwork(on('gw 192.168.1.1'), started)).toBe(false);
    expect(await movedNetwork(on(started), 'gw 192.168.1.1')).toBe(false);
    expect(await movedNetwork(on('gw 192.168.43.1'), 'gw 192.168.1.1')).toBe(true);
    // Not the shell's form: never "moved".
    expect(await movedNetwork(on('something else'), started)).toBe(false);
    expect(await movedNetwork(on('gw 192.168.1.1 11:22:33:44:55:66'), started)).toBe(true);
    expect(await movedNetwork(on('gw 10.0.0.1'), started)).toBe(true);
    // No network right now (cable out), or a shell that cannot tell: not "moved".
    expect(await movedNetwork(on(null), started)).toBe(false);
    expect(await movedNetwork({}, started)).toBe(false);
    expect(await movedNetwork(on('gw 10.0.0.1'), null)).toBe(false);
    expect(
      await movedNetwork({ networkIdentity: () => Promise.reject(new Error('x')) }, started),
    ).toBe(false);
  });

  it('holds a Web Lock until released', async () => {
    const calls: string[] = [];
    let held: Promise<unknown> | null = null;
    const nav = navigator as Navigator & { locks?: unknown };
    const before = Object.getOwnPropertyDescriptor(nav, 'locks');
    Object.defineProperty(nav, 'locks', {
      configurable: true,
      value: {
        request: (name: string, f: () => Promise<unknown>) => {
          calls.push(name);
          held = f();
          return held;
        },
      },
    });
    try {
      const release = holdPageAwake();
      expect(calls).toEqual(['dawa-lan-hub']);
      let done = false;
      void (held as Promise<unknown> | null)?.then(() => (done = true));
      await Promise.resolve();
      expect(done).toBe(false);
      release();
      await new Promise((r) => setTimeout(r, 0));
      expect(done).toBe(true);
    } finally {
      if (before) Object.defineProperty(nav, 'locks', before);
      else delete (nav as { locks?: unknown }).locks;
    }
    // No Web Locks at all: nothing happens.
    expect(() => holdPageAwake()()).not.toThrow();
  });
});
