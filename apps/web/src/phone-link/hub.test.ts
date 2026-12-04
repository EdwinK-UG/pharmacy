import { describe, expect, it } from 'vitest';
import { PhoneHub } from './hub.js';

const file = () =>
  new File([new Uint8Array([0xff, 0xd8, 0xff, 1])], 'p.jpg', { type: 'image/jpeg' });

describe('the phone hub', () => {
  it('gives a barcode to the most recently registered screen, and back to the earlier one after it leaves', async () => {
    const hub = new PhoneHub();
    const got: string[] = [];
    const off1 = hub.register({ barcode: (t) => void got.push(`sell:${t}`) });
    const off2 = hub.register({ barcode: (t) => void got.push(`receive:${t}`) });
    expect(await hub.deliver({ kind: 'barcode', text: '1' })).toBe('handled');
    off2();
    await hub.deliver({ kind: 'barcode', text: '2' });
    off1();
    expect(got).toEqual(['receive:1', 'sell:2']);
  });

  it('never keeps a barcode for later', async () => {
    const hub = new PhoneHub();
    expect(await hub.deliver({ kind: 'barcode', text: '6001234567890' })).toBe('dropped');
    const got: string[] = [];
    hub.register({ barcode: (t) => void got.push(t) });
    await hub.drain();
    expect(got).toEqual([]);
  });

  it('keeps a photo nobody wants yet, and offers it when a screen asks', async () => {
    const hub = new PhoneHub();
    expect(await hub.deliver({ kind: 'invoice', file: file(), page: 1 })).toBe('waiting');
    expect(hub.waiting()).toBe(1);
    const got: (number | undefined)[] = [];
    hub.register({ invoice: (_f, meta) => void got.push(meta.page) });
    await hub.drain();
    expect(got).toEqual([1]);
    expect(hub.waiting()).toBe(0);
  });

  it('a handler can say "not now" and the photo waits', async () => {
    const hub = new PhoneHub();
    let ready = false;
    let taken = 0;
    hub.register({
      pack: () => {
        if (!ready) return false;
        taken += 1;
        return true;
      },
    });
    expect(await hub.deliver({ kind: 'pack', file: file() })).toBe('waiting');
    ready = true;
    await hub.drain();
    expect(taken).toBe(1);
    expect(hub.waiting()).toBe(0);
  });

  it('invoice pages keep their set and page number, and kinds do not cross', async () => {
    const hub = new PhoneHub();
    const seen: string[] = [];
    hub.register({
      invoice: (_f, m) => void seen.push(`inv:${m.set ?? ''}:${String(m.page)}`),
      pack: () => void seen.push('pack'),
    });
    await hub.deliver({ kind: 'invoice', file: file(), set: 's1', page: 2 });
    await hub.deliver({ kind: 'pack', file: file() });
    expect(seen).toEqual(['inv:s1:2', 'pack']);
  });

  it('holds at most six waiting photos (the oldest goes first)', async () => {
    const hub = new PhoneHub();
    for (let i = 0; i < 9; i++) await hub.deliver({ kind: 'pack', file: file() });
    expect(hub.waiting()).toBe(6);
  });

  it('tells observers what happened to each item', async () => {
    const hub = new PhoneHub();
    const log: string[] = [];
    hub.subscribe((i, r) => void log.push(`${i.kind}:${r}`));
    await hub.deliver({ kind: 'barcode', text: 'x' });
    await hub.deliver({ kind: 'pack', file: file() });
    expect(log).toEqual(['barcode:dropped', 'pack:waiting']);
  });

  it('while locked: a barcode is refused, a photo waits, and nothing runs until unlocked', async () => {
    const hub = new PhoneHub();
    const ran: string[] = [];
    hub.register({
      barcode: (t) => void ran.push(`b:${t}`),
      invoice: () => void ran.push('inv'),
    });
    hub.setLocked(true);
    expect(await hub.deliver({ kind: 'barcode', text: '1' })).toBe('locked');
    expect(await hub.deliver({ kind: 'invoice', file: file(), page: 1 })).toBe('locked');
    await hub.drain();
    expect(ran).toEqual([]);
    expect(hub.waiting()).toBe(1);
    hub.setLocked(false);
    await hub.drain();
    expect(ran).toEqual(['inv']);
    expect(await hub.deliver({ kind: 'barcode', text: '2' })).toBe('handled');
  });
});
