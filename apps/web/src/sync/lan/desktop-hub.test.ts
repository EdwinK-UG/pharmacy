import { describe, expect, it } from 'vitest';
import { frameSender, packFrames, type RawInvoke } from './desktop-hub.js';

/** The shell's `unpack_frames` (apps/desktop/src-tauri/src/lan.rs), for checking what arrives. */
function unpack(body: Uint8Array): Uint8Array[] {
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const out: Uint8Array[] = [];
  for (let at = 0; at < body.length; ) {
    const len = view.getUint32(at);
    out.push(body.slice(at + 4, at + 4 + len));
    at += 4 + len;
  }
  return out;
}

/** A seeded random number in [0, 1). */
function rng(seed: number): () => number {
  let x = seed;
  return () => {
    x = (x * 1_103_515_245 + 12_345) % 2 ** 31;
    return x / 2 ** 31;
  };
}

/**
 * A shell that runs each call as its own task after a random delay, as Tauri does with async
 * commands: calls that overlap reach the hub in any order. Records each till's frames in the order
 * they reach the hub.
 */
function racingShell(seed: number) {
  const random = rng(seed);
  const atHub = new Map<number, string[]>();
  let calls = 0;
  const invoke: RawInvoke = (cmd, args, opts) => {
    calls += 1;
    expect(cmd).toBe('lan_hub_send');
    const peer = Number(opts?.headers?.['x-peer']);
    const frames = args instanceof Uint8Array ? unpack(args) : [args as Uint8Array];
    return new Promise((resolve) => {
      setTimeout(
        () => {
          const list = atHub.get(peer) ?? [];
          for (const f of frames) list.push(new TextDecoder().decode(f));
          atHub.set(peer, list);
          resolve(null);
        },
        Math.floor(random() * 4),
      );
    });
  };
  return { invoke, atHub, calls: () => calls };
}

/** Messages to 3 tills, each of 1 to 6 frames, sent a few per task like the channel does. */
async function sendMessages(send: (peer: number, data: Uint8Array) => void, seed: number) {
  const random = rng(seed);
  const sent = new Map<number, string[]>();
  for (let m = 0; m < 120; m++) {
    const peer = 1 + Math.floor(random() * 3);
    const parts = 1 + Math.floor(random() * 6);
    for (let p = 0; p < parts; p++) {
      const frame = `m${String(m)}/p${String(p)}`;
      send(peer, new TextEncoder().encode(frame));
      sent.set(peer, [...(sent.get(peer) ?? []), frame]);
    }
    if (random() < 0.5) await new Promise((r) => setTimeout(r, Math.floor(random() * 3)));
  }
  return sent;
}

async function settled(shell: { atHub: Map<number, string[]> }, sent: Map<number, string[]>) {
  const total = [...sent.values()].reduce((n, l) => n + l.length, 0);
  for (let i = 0; i < 400; i++) {
    const arrived = [...shell.atHub.values()].reduce((n, l) => n + l.length, 0);
    if (arrived === total) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('not every frame arrived');
}

describe('desktop hub: frames reach a till in the order they were sent (R6-S1)', () => {
  it('in order for every till, through a shell that runs calls in any order', async () => {
    for (const seed of [1, 7, 42]) {
      const shell = racingShell(seed);
      const sent = await sendMessages(frameSender(shell.invoke).send, seed + 100);
      await settled(shell, sent);
      for (const [peer, frames] of sent)
        expect(shell.atHub.get(peer), `till ${peer}`).toEqual(frames);
      // One call per till per task, not one per frame.
      const frames = [...sent.values()].reduce((n, l) => n + l.length, 0);
      expect(shell.calls()).toBeLessThan(frames / 2);
    }
  });

  it('the same shell does reorder one call per frame (what the old send did)', async () => {
    let swapped = false;
    for (const seed of [1, 7, 42]) {
      const shell = racingShell(seed);
      const old = (peer: number, data: Uint8Array) => {
        void shell.invoke('lan_hub_send', packFrames([data]), {
          headers: { 'x-peer': String(peer) },
        });
      };
      const sent = await sendMessages(old, seed + 100);
      await settled(shell, sent);
      for (const [peer, frames] of sent) {
        if (JSON.stringify(shell.atHub.get(peer)) !== JSON.stringify(frames)) swapped = true;
      }
    }
    expect(swapped).toBe(true);
  });

  it("a failed call does not stop the till's later messages", async () => {
    const got: string[] = [];
    let first = true;
    const { send } = frameSender((_cmd, args) => {
      if (first) {
        first = false;
        return Promise.reject(new Error('the hub stopped'));
      }
      for (const f of unpack(args as Uint8Array)) got.push(new TextDecoder().decode(f));
      return Promise.resolve(null);
    });
    send(9, new TextEncoder().encode('lost'));
    await new Promise((r) => setTimeout(r, 1));
    send(9, new TextEncoder().encode('a'));
    send(9, new TextEncoder().encode('b'));
    await new Promise((r) => setTimeout(r, 5));
    expect(got).toEqual(['a', 'b']);
  });

  it('a close goes to the shell after what was sent to that till just before it', async () => {
    // A slow send: the close used to be handed over at once and so overtook it (an answer said
    // just before the close, such as a refusal, was lost).
    const order: string[] = [];
    const sender = frameSender((cmd, args) => {
      if (cmd === 'lan_hub_close_peer') {
        order.push(`close ${String((args as { peer: number }).peer)}`);
        return Promise.resolve(null);
      }
      const text = unpack(args as Uint8Array).map((f) => new TextDecoder().decode(f));
      return new Promise((resolve) =>
        setTimeout(() => {
          order.push(`send ${text.join('+')}`);
          resolve(null);
        }, 5),
      );
    });
    sender.send(4, new TextEncoder().encode('refused'));
    sender.send(5, new TextEncoder().encode('other till'));
    sender.close(4);
    await new Promise((r) => setTimeout(r, 30));
    expect(order.indexOf('send refused')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('close 4')).toBeGreaterThan(order.indexOf('send refused'));
    // The other till's frames were not held back by the close, nor lost.
    expect(order).toContain('send other till');
  });

  it('packs frames as the shell unpacks them, empty frames included', () => {
    const frames = [new Uint8Array([1, 2, 3]), new Uint8Array(0), new Uint8Array(70_000).fill(7)];
    const body = packFrames(frames);
    expect(body.length).toBe(4 * 3 + 3 + 70_000);
    expect(unpack(body)).toEqual(frames);
  });
});
