import { afterEach, describe, expect, it, vi } from 'vitest';
import { addMissing } from './old-webview.js';

/** Runs `check` with these built-ins missing, as on an older WebView, then puts them back. */
const undo: (() => void)[] = [];
function without(target: object, ...names: (string | symbol)[]): void {
  for (const name of names) {
    const own = Object.getOwnPropertyDescriptor(target, name);
    if (!own) continue;
    Reflect.deleteProperty(target, name);
    undo.push(() => Object.defineProperty(target, name, own));
  }
}
afterEach(() => {
  while (undo.length > 0) undo.pop()?.();
});

const typed = Object.getPrototypeOf(Uint8Array.prototype) as object;

describe('old-webview', () => {
  it('fills in the array, string and object methods', async () => {
    for (const name of [
      'at',
      'findLast',
      'findLastIndex',
      'toSorted',
      'toReversed',
      'toSpliced',
      'with',
    ])
      without(Array.prototype, name);
    without(String.prototype, 'at');
    without(String.prototype, 'replaceAll');
    without(typed, 'at');
    without(Object, 'hasOwn');
    addMissing();

    const list = [3, 1, 2];
    expect([list.at(-1), list.at(0), list.at(9)]).toEqual([2, 3, undefined]);
    expect('abc'.at(-1)).toBe('c');
    expect(new Uint8Array([7, 8]).at(-1)).toBe(8);
    expect(list.findLast((x) => x > 1)).toBe(2);
    expect(list.findLast((x) => x > 9)).toBeUndefined();
    expect(list.findLastIndex((x) => x > 2)).toBe(0);
    expect(list.toSorted()).toEqual([1, 2, 3]);
    expect(list.toSorted((a, b) => b - a)).toEqual([3, 2, 1]);
    expect(list.toReversed()).toEqual([2, 1, 3]);
    expect(list.toSpliced(1, 1)).toEqual([3, 2]);
    expect(list.with(-1, 9)).toEqual([3, 1, 9]);
    expect(() => list.with(3, 0)).toThrow(RangeError);
    expect(list).toEqual([3, 1, 2]);
    expect(Object.keys(list)).toEqual(['0', '1', '2']);
    expect('a.b.c'.replaceAll('.', '-')).toBe('a-b-c');
    expect('aXbX'.replaceAll(/x/gi, '')).toBe('ab');
    expect(() => 'a'.replaceAll(/a/, '')).toThrow(TypeError);
    expect(Object.hasOwn({ a: 1 }, 'a')).toBe(true);
    expect(Object.hasOwn({ a: 1 }, 'toString')).toBe(false);
  });

  it('copies plain data without sharing it', () => {
    without(globalThis, 'structuredClone');
    addMissing();
    const points = new Float32Array([1, 2, 3, 4]);
    const from = {
      list: [1, [2, null, undefined]],
      when: new Date(5),
      map: new Map([['a', { b: 1 }]]),
      set: new Set([1]),
      part: points.subarray(1, 3),
      bytes: new DataView(points.buffer, 4, 8),
      self: null as unknown,
    };
    from.self = from;
    const copy = structuredClone(from);
    expect(copy).toEqual(from);
    expect(copy.self).toBe(copy);
    expect(copy.map.get('a')).not.toBe(from.map.get('a'));
    expect([...copy.part]).toEqual([2, 3]);
    copy.part[0] = 9;
    expect(points[1]).toBe(2);
    expect(copy.bytes.byteLength).toBe(8);
    expect(() => structuredClone(() => 1)).toThrow('cannot be cloned');
    expect(() => structuredClone({ photo: new Blob(['x']) })).toThrow('cannot be cloned');
  });

  it('makes version 4 ids and signals that time out', async () => {
    without(Object.getPrototypeOf(crypto) as object, 'randomUUID');
    without(AbortSignal, 'timeout');
    addMissing();
    const ids = new Set(Array.from({ length: 50 }, () => crypto.randomUUID()));
    expect(ids.size).toBe(50);
    for (const id of ids)
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const signal = AbortSignal.timeout(5);
    expect(signal.aborted).toBe(false);
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
  });

  it('has what the PDF reader needs: open promises, joined signals and streams in a loop', async () => {
    without(Promise, 'withResolvers');
    without(AbortSignal, 'any');
    without(ReadableStream.prototype, Symbol.asyncIterator, 'values');
    addMissing();

    const good = Promise.withResolvers<number>();
    good.resolve(4);
    expect(await good.promise).toBe(4);
    const bad = Promise.withResolvers<number>();
    bad.reject(new Error('no'));
    await expect(bad.promise).rejects.toThrow('no');

    const one = new AbortController();
    const joined = AbortSignal.any([new AbortController().signal, one.signal]);
    expect(joined.aborted).toBe(false);
    one.abort('stop');
    expect([joined.aborted, joined.reason]).toEqual([true, 'stop']);
    expect(AbortSignal.any([one.signal]).aborted).toBe(true);

    const cancelled = vi.fn();
    const numbers = () => {
      let n = 0;
      return new ReadableStream<number>({
        pull: (out) => (n < 3 ? out.enqueue(n++) : out.close()),
        cancel: cancelled,
      });
    };
    const all: number[] = [];
    for await (const n of numbers() as unknown as AsyncIterable<number>) all.push(n);
    expect(all).toEqual([0, 1, 2]);
    expect(cancelled).not.toHaveBeenCalled();
    const stream = numbers();
    for await (const n of stream as unknown as AsyncIterable<number>) if (n === 1) break;
    expect(cancelled).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it('packs sync data like a WebView that knows deflate-raw, and reads what it wrote', async () => {
    const data = new TextEncoder().encode(JSON.stringify(Array(500).fill({ op: 'sale.recorded' })));
    const run = async (stream: object, bytes: Uint8Array) =>
      new Uint8Array(
        await new Response(
          new Blob([bytes as Uint8Array<ArrayBuffer>])
            .stream()
            .pipeThrough(stream as TransformStream<Uint8Array, Uint8Array>),
        ).arrayBuffer(),
      );
    const native = {
      pack: globalThis.CompressionStream,
      unpack: globalThis.DecompressionStream,
    };
    for (const name of ['CompressionStream', 'DecompressionStream'] as const) {
      const Real = globalThis[name];
      globalThis[name] = function (format: CompressionFormat) {
        if (format === 'deflate-raw') throw new TypeError('Unsupported compression format');
        return new Real(format);
      } as never;
      undo.push(() => (globalThis[name] = Real as never));
    }
    addMissing();
    const packed = await run(new CompressionStream('deflate-raw'), data);
    expect(packed.length).toBeLessThan(data.length / 5);
    expect(await run(new native.unpack('deflate-raw'), packed)).toEqual(data);
    const theirs = await run(new native.pack('deflate-raw'), data);
    expect(await run(new DecompressionStream('deflate-raw'), theirs)).toEqual(data);
    const gzip = await run(new CompressionStream('gzip'), data);
    expect([...gzip.slice(0, 2)]).toEqual([0x1f, 0x8b]);
  });

  it('leaves a newer WebView as it is', () => {
    const before = [Array.prototype.at, Object.hasOwn, globalThis.CompressionStream];
    addMissing();
    expect([Array.prototype.at, Object.hasOwn, globalThis.CompressionStream]).toEqual(before);
  });
});
