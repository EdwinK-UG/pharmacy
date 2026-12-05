import { describe, expect, it } from 'vitest';
import { checkNetwork, compareNetwork, holdPageAwake } from './hub-guard.js';

describe('the hub PC page keeps serving (ADR-027 §2a)', () => {
  const started = 'gw 192.168.1.1 aa:bb:cc:dd:ee:ff';

  it('another gateway is another network; a hidden hardware address or an unknown never is', () => {
    expect(compareNetwork(started, started)).toEqual({ moved: false, keep: started });
    expect(compareNetwork(started, 'gw 192.168.1.1 11:22:33:44:55:66')).toMatchObject({
      moved: true,
    });
    expect(compareNetwork(started, 'gw 10.0.0.1')).toMatchObject({ moved: true });
    // The gateway's hardware address hidden now (a hotspot, a lookup that missed it): the
    // address alone decides.
    expect(compareNetwork(started, 'gw 192.168.1.1')).toEqual({ moved: false, keep: started });
    // No network right now, or not the shell's form: not "moved".
    expect(compareNetwork(started, null)).toEqual({ moved: false, keep: started });
    expect(compareNetwork(started, 'something else')).toEqual({ moved: false, keep: started });
  });

  it('what was unknown at the start is recorded once known, then compared (review S5)', () => {
    // No network at the start: the first known one is kept, a later other one is a move.
    const first = compareNetwork(null, 'gw 10.0.0.1');
    expect(first).toEqual({ moved: false, keep: 'gw 10.0.0.1' });
    expect(compareNetwork(first.keep, 'gw 192.168.1.1')).toMatchObject({ moved: true });
    // The hardware address unknown at the start: learned, then a different one is a move.
    const learned = compareNetwork('gw 192.168.1.1', started);
    expect(learned).toEqual({ moved: false, keep: started });
    expect(compareNetwork(learned.keep, 'gw 192.168.1.1 11:22:33:44:55:66')).toMatchObject({
      moved: true,
    });
  });

  it('a shell that cannot tell, or fails, is unknown', async () => {
    expect(await checkNetwork({}, started)).toEqual({ moved: false, keep: started });
    expect(
      await checkNetwork({ networkIdentity: () => Promise.reject(new Error('x')) }, started),
    ).toEqual({ moved: false, keep: started });
    expect(
      await checkNetwork({ networkIdentity: () => Promise.resolve('gw 10.0.0.1') }, started),
    ).toMatchObject({ moved: true });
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
