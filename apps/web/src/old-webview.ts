import { Deflate, Inflate } from 'fflate';

/**
 * What an older Android System WebView is missing (the versions are Chrome's). The Android build
 * loads this before the app and at the top of each worker (vite.config.ts, `oldWebviewPlugin`); the
 * Windows and Chrome builds do not contain it. Each part is added only where the WebView lacks it.
 */
type Obj = Record<string, unknown>;

function add(target: object, name: string | symbol, value: unknown): void {
  if (name in target) return;
  Object.defineProperty(target, name, { value, writable: true, configurable: true });
}

/** Sync packs its changes with `deflate-raw`; Chrome 80 to 102 has only gzip and deflate. */
function rawStream(
  Codec: typeof Deflate | typeof Inflate,
): TransformStream<Uint8Array, Uint8Array> {
  const codec = new Codec();
  return new TransformStream<Uint8Array, Uint8Array>({
    start(out) {
      codec.ondata = (chunk) => {
        if (chunk.length > 0) out.enqueue(chunk);
      };
    },
    transform: (chunk) => codec.push(chunk),
    flush: () => codec.push(new Uint8Array(0), true),
  });
}
/** `structuredClone` for the plain data the photo and PDF readers copy. Nothing is transferred. */
function clone(value: unknown, seen = new Map<object, unknown>()): unknown {
  if (typeof value === 'function' || typeof value === 'symbol')
    throw new DOMException('This value cannot be cloned', 'DataCloneError');
  if (typeof value !== 'object' || value === null) return value;
  if (seen.has(value)) return seen.get(value);
  const keep = <T extends object>(copy: T): T => {
    seen.set(value, copy);
    return copy;
  };
  if (value instanceof Date) return keep(new Date(value));
  if (value instanceof RegExp) return keep(new RegExp(value));
  if (value instanceof ArrayBuffer) return keep(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    const View = value.constructor as new (b: ArrayBufferLike, at: number, n: number) => object;
    const length = 'length' in value ? (value.length as number) : value.byteLength;
    return keep(new View(clone(value.buffer, seen) as ArrayBuffer, value.byteOffset, length));
  }
  if (value instanceof Map) {
    const copy = keep(new Map());
    for (const [k, v] of value) copy.set(clone(k, seen), clone(v, seen));
    return copy;
  }
  if (value instanceof Set) {
    const copy = keep(new Set());
    for (const v of value) copy.add(clone(v, seen));
    return copy;
  }
  // A picture or a file has no fields to copy: an empty object in its place would go unnoticed.
  const tag = Object.prototype.toString.call(value);
  if (!['[object Object]', '[object Array]', '[object Error]'].includes(tag))
    throw new DOMException(`${tag} cannot be cloned here`, 'DataCloneError');
  const copy = keep((Array.isArray(value) ? new Array(value.length) : {}) as Obj);
  for (const [k, v] of Object.entries(value)) copy[k] = clone(v, seen);
  return copy;
}

export function addMissing(): void {
  // Chrome 85 and 92.
  add(String.prototype, 'replaceAll', function (this: string, find: string | RegExp, to: never) {
    if (find instanceof RegExp) {
      if (!find.global) throw new TypeError('replaceAll must be called with a global RegExp');
      return this.replace(find, to);
    }
    return this.replace(new RegExp(String(find).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), 'g'), to);
  });
  function at(this: ArrayLike<unknown>, index: number): unknown {
    const i = Math.trunc(index) || 0;
    return this[i < 0 ? this.length + i : i];
  }
  for (const type of [Array, String, Object.getPrototypeOf(Uint8Array) as typeof Uint8Array]) {
    add(type.prototype, 'at', at);
  }

  // Chrome 93.
  add(Object, 'hasOwn', (target: object, key: PropertyKey) =>
    Object.prototype.hasOwnProperty.call(target, key),
  );

  // Chrome 97.
  type Test = (value: unknown, index: number, all: unknown[]) => unknown;
  function findLastIndex(this: unknown[], test: Test, self?: unknown): number {
    for (let i = this.length - 1; i >= 0; i--) if (test.call(self, this[i], i, this)) return i;
    return -1;
  }
  add(Array.prototype, 'findLastIndex', findLastIndex);
  add(Array.prototype, 'findLast', function (this: unknown[], test: Test, self?: unknown) {
    return this[findLastIndex.call(this, test, self)];
  });

  // Chrome 110: the copying versions of sort, reverse, splice and assignment.
  add(
    Array.prototype,
    'toSorted',
    function (this: unknown[], by?: (a: unknown, b: unknown) => number) {
      return [...this].sort(by);
    },
  );
  add(Array.prototype, 'toReversed', function (this: unknown[]) {
    return [...this].reverse();
  });
  add(Array.prototype, 'toSpliced', function (this: unknown[], ...args: [number, number]) {
    const copy = [...this];
    copy.splice(...args);
    return copy;
  });
  add(Array.prototype, 'with', function (this: unknown[], index: number, value: unknown) {
    const copy = [...this];
    const i = Math.trunc(index) || 0;
    const place = i < 0 ? copy.length + i : i;
    if (place < 0 || place >= copy.length) throw new RangeError('Invalid index');
    copy[place] = value;
    return copy;
  });

  // Chrome 92.
  if (typeof crypto !== 'undefined') {
    add(Object.getPrototypeOf(crypto) as object, 'randomUUID', () => {
      const b = crypto.getRandomValues(new Uint8Array(16));
      b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
      b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
      const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
      return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
    });
  }

  // Chrome 98.
  add(globalThis, 'structuredClone', (value: unknown) => clone(value));

  // Chrome 103.
  if (typeof AbortSignal !== 'undefined') {
    add(AbortSignal, 'timeout', (ms: number) => {
      const stop = new AbortController();
      setTimeout(() => stop.abort(new DOMException('signal timed out', 'TimeoutError')), ms);
      return stop.signal;
    });
    // Chrome 116.
    add(AbortSignal, 'any', (signals: Iterable<AbortSignal>) => {
      const stop = new AbortController();
      for (const signal of signals) {
        if (signal.aborted) stop.abort(signal.reason);
        else signal.addEventListener('abort', () => stop.abort(signal.reason), { once: true });
      }
      return stop.signal;
    });
  }

  // Chrome 119 and 124, for the PDF reader. Its own build for older browsers brings the rest.
  add(Promise, 'withResolvers', () => {
    let resolve: unknown;
    let reject: unknown;
    const promise = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  });
  if (typeof ReadableStream !== 'undefined') {
    add(ReadableStream.prototype, Symbol.asyncIterator, async function* (this: ReadableStream) {
      const reader = this.getReader() as ReadableStreamDefaultReader<unknown>;
      let ended = false;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if ((ended = done)) return;
          yield value;
        }
      } finally {
        if (!ended) await reader.cancel();
        reader.releaseLock();
      }
    });
  }

  for (const [name, Codec] of [
    ['CompressionStream', Deflate],
    ['DecompressionStream', Inflate],
  ] as const) {
    const scope = globalThis as unknown as Obj;
    const Native = scope[name] as (new (format: string) => object) | undefined;
    if (!Native) continue;
    try {
      new Native('deflate-raw');
    } catch {
      scope[name] = function (format: string) {
        return format === 'deflate-raw' ? rawStream(Codec) : new Native(format);
      };
    }
  }

  // Chrome 102. The class is styled by scripts/lib/old-webview-css.mjs.
  if (typeof HTMLElement !== 'undefined' && !('inert' in HTMLElement.prototype)) {
    document.documentElement.classList.add('no-inert');
  }
}

addMissing();
