import type * as Whisper from '@fugood/node-whisper-wasm';
const cacheName = 'dawa-voice-small-en-v1';
const modelPath = () => new URL('/voice-v1/ggml-small.en-q5_0.bin', location.href).href;
let engine: Promise<Whisper.WhisperContext> | undefined;
let runtime: typeof Whisper | undefined;
const nativeHost = 'http://127.0.0.1:18796';
// Set when the running helper can recheck orders. Older helpers keep the previous path.
let searchable = false;
// Set when it can also drop a reading that is no longer needed.
let stoppable = false;
/** Support can switch rechecks off on one computer without a new release. */
export const rereadSwitch = 'dawa.voice.reread';
const rereadAllowed = () => {
  try {
    return localStorage.getItem(rereadSwitch) !== 'off';
  } catch {
    return true;
  }
};
export async function nativeReady() {
  searchable = stoppable = false;
  try {
    const r = await fetch(nativeHost + '/ready', {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(4000),
    });
    const ready = r.ok && (await r.text()) === 'dawa-native-1';
    searchable = ready && r.headers.get('X-Dawa-Search') === '1';
    stoppable = searchable && r.headers.get('X-Dawa-Stop') === '1';
    return ready;
  } catch {
    return false;
  }
}
export async function installed() {
  return !!(await (await caches.open(cacheName)).match(modelPath()));
}
export async function install(file: File) {
  if (file.size !== 175222905) throw Error('Choose ggml-small.en-q5_0.bin (175 MB).');
  const bytes = await file.arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (
    Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('') !==
    '785eb47dbbcdbaaeb7ccf4921477ca3b7efc509792ec50ee68e73b5a8af8dc70'
  )
    throw Error('Model verification failed. Choose the original Small English Q5 file.');
  await (await caches.open(cacheName)).put(modelPath(), new Response(bytes));
}
async function load() {
  if (!runtime) {
    const path = '/voice-v1/index.js';
    runtime = (await import(/* @vite-ignore */ path)) as typeof Whisper;
    runtime.configureWasm({ worker: true, threads: false });
  }
  return runtime.initWhisper({ filePath: modelPath(), modelCacheName: cacheName, useGpu: false });
}
export function warm() {
  engine ??= load().catch((e: unknown) => {
    engine = undefined;
    throw e;
  });
  return engine;
}
// 16 kHz mono. Keep 350 ms around speech and leave every interior pause intact.
export function speechWindow(samples: Float32Array) {
  let first = -1,
    last = 0;
  for (let i = 0; i < samples.length; i += 320) {
    let energy = 0;
    const end = Math.min(samples.length, i + 320);
    for (let j = i; j < end; j++) {
      const v = samples[j] ?? 0;
      energy += v * v;
    }
    if (energy > (end - i) * 0.003 ** 2) {
      if (first < 0) first = i;
      last = end;
    }
  }
  if (first < 0) return samples;
  return samples.subarray(Math.max(0, first - 5600), last + 5600);
}
// Whisper's audio encoder uses 50 frames per second, up to a 30 second window.
export function audioFrames(length: number) {
  return Math.min(1500, Math.max(160, Math.ceil(length / 320) + 64));
}
// With under nine seconds to listen to, Whisper can write one order several times. Silence
// at the end gives it that room without a new helper.
const room = 8.72 * 16000;
export function withRoom(samples: Int16Array<ArrayBuffer>, again = false) {
  const length = Math.min(30 * 16000, Math.max(samples.length, room) + (again ? 80000 : 0));
  if (samples.length >= length) return samples;
  const out = new Int16Array(length);
  out.set(samples);
  return out;
}
// A native second pass uses exactly the samples from the same immutable recording.
const retrySamples = new WeakMap<Blob, Int16Array<ArrayBuffer>>();
async function decodeRecording(blob: Blob) {
  const context = new OfflineAudioContext(1, 1, 16000);
  const pcm = await context.decodeAudioData(await blob.arrayBuffer());
  const data = speechWindow(pcm.getChannelData(0));
  if (data.length < 4800 || !data.some((v) => Math.abs(v) > 0.01))
    throw Error('No clear speech. Try again.');
  return data;
}
const patience = 60000;
/**
 * The helper reads one recording at a time and goes on with one that the page no longer waits for,
 * for example after leaving Voice Sale. A new recording waits for that instead of being lost.
 */
export async function ask(path: string, init: RequestInit, active: () => boolean = () => true) {
  const until = Date.now() + patience;
  for (;;) {
    const r = await fetch(nativeHost + path, {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      ...init,
      signal: AbortSignal.timeout(90000),
    });
    if (r.status !== 429 || Date.now() >= until) return r;
    await new Promise((done) => setTimeout(done, 300));
    if (!active()) throw Error('Recording cancelled');
  }
}
export async function recognize(blob: Blob, native = false, retry = false) {
  if (native) {
    let samples = retry ? retrySamples.get(blob) : undefined;
    retrySamples.delete(blob);
    if (!samples) {
      const data = await decodeRecording(blob);
      samples = new Int16Array(data.length);
      for (let i = 0; i < data.length; i++) {
        samples[i] = Math.max(-32768, Math.min(32767, Math.round((data[i] ?? 0) * 32768)));
      }
      samples = withRoom(samples);
      if (!retry) retrySamples.set(blob, samples);
    }
    const r = await ask(retry ? '/orders/plain' : '/orders', {
      headers: { 'Content-Type': 'application/octet-stream' },
      body: samples,
    });
    if (!r.ok)
      throw Error(
        r.status === 429
          ? 'Voice engine is busy. Try again.'
          : 'Native engine unavailable. Restart DawaTill and retry.',
      );
    const result = (await r.json()) as { text?: string };
    if (!result.text?.trim()) throw Error('No orders heard. Try again.');
    return result.text.trim();
  }
  const data = await decodeRecording(blob);
  const model = await warm();
  const { text, doubtful } = await readTwice(async (again) => {
    const frames = audioFrames(data.length);
    const { result } = await model.transcribeData(data, {
      language: 'en',
      audioCtx: again ? Math.min(1500, Math.max(500, frames + 250)) : frames,
      temperature: 0,
      bestOf: 1,
      prompt: retry
        ? ''
        : 'Pharmacy orders. Quantities, tablets, capsules, strips, bottles, tubes and vials.',
    }).promise;
    return result.trim();
  }, data.length / 16000);
  if (!text) throw Error('No orders heard. Try again.');
  if (doubtful) throw Error('Could not hear this clearly. Try again.');
  return text;
}

// Mixed-order native rechecks use only audio from this take.
import { recoverOrder } from './voice-recovery.js';
import { matchList } from './voice-recovery-match.js';
import { loadRegisteredNames } from './voice-names.js';
import { readOrders, readTwice, saidMore, settings, withoutLookalikes } from './voice-reread.js';
import type { Feed, Heard, Line, Path } from './voice-reread.js';
type Recovered = {
  lines: Line[];
  recheckFailed: boolean;
  /** There was more speech than text, also after listening again in parts. */
  missed?: boolean;
  result: string;
  transcript: string;
  retry: boolean;
};
// One reading per 30 seconds. Doubtful orders are then scored against stock in the
// helper, which still holds the encoded audio of its last reading.
async function rereadNative(
  pcm: Int16Array<ArrayBuffer> | Feed,
  products: Parameters<typeof recoverOrder>[0],
  active: () => boolean,
  turn?: Turn,
): Promise<Recovered> {
  await loadRegisteredNames();
  let take = 0,
    offset = 0;
  const post = async (path: string, body: Int16Array<ArrayBuffer> | string) => {
    await turn?.stopping;
    if (!active()) throw Error('Recording cancelled');
    if (turn?.over) throw Error('More was said');
    const type = typeof body === 'string' ? 'application/json' : 'application/octet-stream';
    if (turn) turn.reading = path === '/orders';
    const r = await ask(path, { headers: { 'Content-Type': type }, body }, active).finally(() => {
      if (turn) turn.reading = false;
    });
    if (!r.ok)
      throw Error(
        r.status === 429
          ? 'Voice engine is busy. Try again.'
          : 'Native engine unavailable. Restart DawaTill and retry.',
      );
    return (await r.json()) as { text?: string; take?: number; at?: number; paths?: Path[] };
  };
  const { lines, texts, failed, missed } = await readOrders(products, pcm, {
    read: async (part, again) => {
      const view = speechWindow(Float32Array.from(part, (v) => v / 32768));
      offset = view.byteOffset / 4;
      const samples = part.subarray(offset, offset + view.length);
      if (samples.length < 3200) return '';
      const reply = await post('/orders', withRoom(samples, again));
      take = reply.take ?? 0;
      return reply.text ?? '';
    },
    end: async (before) => {
      const { at = 0 } = await post('/orders/time', JSON.stringify({ take, before }));
      return offset + Math.round(at * 16000);
    },
    search: async (request) =>
      (await post('/orders/search', JSON.stringify({ ...request, take }))).paths ?? [],
  });
  const transcript = texts
    .map((t) => t.trim())
    .filter(Boolean)
    .join(' ');
  if (!transcript || !lines.length) throw Error('No orders heard. Try again.');
  return { lines, recheckFailed: failed, missed, result: transcript, transcript, retry: failed };
}
/** A reading that was started in a pause, and whether there is something newer to read. */
type Turn = { over: boolean; reading: boolean; stopping?: Promise<unknown> };
async function samplesOf(blob: Blob) {
  const raw = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(await blob.arrayBuffer());
  const data = raw.getChannelData(0);
  if (data.length < 4800 || !data.some((v) => Math.abs(v) > 0.01))
    throw Error('No clear speech. Try again.');
  const pcm = new Int16Array(data.length);
  for (let i = 0; i < data.length; i++)
    pcm[i] = Math.max(-32768, Math.min(32767, Math.round((data[i] ?? 0) * 32768)));
  return pcm;
}
const firstPart = settings.window * 16000;
/** Support can switch reading ahead off on one computer without a new release. */
export const aheadSwitch = 'dawa.voice.ahead';
const aheadAllowed = () => {
  try {
    return localStorage.getItem(aheadSwitch) !== 'off';
  } catch {
    return true;
  }
};
/**
 * Reads while the list is still being spoken, so that less is left to do after Stop: the start of
 * a long recording, and in each pause everything so far. Nothing is shown before Stop. With a
 * helper that cannot drop a reading, short recordings are read after Stop.
 */
export function readAhead(
  products: Parameters<typeof recoverOrder>[0],
  active: () => boolean,
): {
  heard: (soFar: Blob, seconds: number, paused?: boolean) => void;
  finish: (blob: Blob) => Promise<Recovered>;
} {
  const whole = (blob: Blob) => recoverNative(blob, products, active);
  if (!searchable || !rereadAllowed() || !aheadAllowed())
    return { heard: () => undefined, finish: whole };
  let waiting: { samples: number; read: number; give: (heard: Heard) => void } | undefined,
    complete: Heard | undefined,
    // The last pause, if something else was being read then.
    pause: Heard | undefined,
    // How much the reading that is going on has, if it was started in a pause.
    guess = 0,
    reading: Promise<Recovered | undefined> | undefined,
    decoding = false;
  const turn: Turn = { over: false, reading: false };
  const take = (heard: Heard) => {
    turn.over = false;
    guess = heard.paused ? heard.pcm.length : 0;
    return heard;
  };
  const feed: Feed = (samples, read) => {
    guess = 0;
    const next = complete ?? pause;
    pause = undefined;
    if (next && (next.ended || saidMore(next.pcm, read))) return Promise.resolve(take(next));
    return new Promise((give) => {
      waiting = { samples, read, give: (heard) => give(take(heard)) };
    });
  };
  const offer = (heard: Heard) => {
    if (waiting) {
      if (!heard.ended && heard.pcm.length <= waiting.samples)
        if (!heard.paused || !saidMore(heard.pcm, waiting.read)) return;
      const { give } = waiting;
      waiting = undefined;
      give(heard);
      return;
    }
    if (heard.paused) pause = heard;
    if (!guess || !saidMore(heard.pcm, guess)) return;
    turn.over = true;
    if (turn.reading)
      turn.stopping = fetch(nativeHost + '/orders/stop', {
        method: 'POST',
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(4000),
      }).catch(() => undefined);
  };
  return {
    heard(soFar, seconds, paused = false) {
      const early = paused && stoppable;
      // Without a pause or this many seconds there is nothing to read yet.
      if (complete || (!early && (decoding || seconds * 16000 < (waiting?.samples ?? firstPart))))
        return;
      if (!early) decoding = true;
      // If anything fails here, the whole recording is read after Stop as usual.
      reading ??= rereadNative(feed, products, active, turn).catch(() => undefined);
      void samplesOf(soFar)
        .then((pcm) => {
          if (!complete && (early || waiting)) offer({ pcm, ended: false, paused: early });
        })
        .catch(() => undefined)
        .finally(() => {
          if (!early) decoding = false;
        });
    },
    async finish(blob) {
      if (!reading) return whole(blob);
      const pcm = await samplesOf(blob);
      complete = { pcm, ended: true };
      offer(complete);
      return (await reading) ?? whole(blob);
    },
  };
}
export async function recoverNative(
  blob: Blob,
  products: Parameters<typeof recoverOrder>[0],
  active: () => boolean,
): Promise<Recovered> {
  const pcm = await samplesOf(blob);
  if (searchable && rereadAllowed()) return rereadNative(pcm, products, active);
  const texts: string[] = [];
  let recheckFailed = false;
  const lines = await recoverOrder(products, pcm, async (part, mode, hint) => {
    try {
      if (!active()) throw Error('Recording cancelled');
      const view = speechWindow(Float32Array.from(part, (v) => v / 32768));
      const samples = part.subarray(view.byteOffset / 4, view.byteOffset / 4 + view.length);
      if (samples.length < 3200) return '';
      const path = ['', '/plain', '/strength', '/hint'][mode];
      const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
      if (mode === 3 && hint) headers['X-Dawa-Hint'] = hint;
      const listen = async (again: boolean) => {
        const body = withRoom(samples, again);
        const r = await ask('/orders' + path, { headers, body }, active);
        if (!r.ok) throw Error('Voice recheck unavailable. Verify the order or retry.');
        return String(((await r.json()) as { text?: string }).text ?? '');
      };
      // Rechecks of a single order never add rows, so only the full reading needs this.
      const { text, doubtful } = texts.length
        ? { text: await listen(false), doubtful: false }
        : await readTwice(listen, samples.length / 16000);
      if (!texts.length && !text.trim()) throw Error('No orders heard. Try again.');
      texts.push(text);
      if (doubtful) throw Error('Voice recheck unavailable. Verify the order or retry.');
      return text;
    } catch (error) {
      recheckFailed = texts.length > 0;
      throw error;
    }
  }).catch((error: unknown) => {
    if (!active() || !recheckFailed || !texts[0]) throw error;
    return matchList(products, texts[0]);
  });
  return {
    lines: withoutLookalikes(products, lines),
    recheckFailed,
    result: texts[0] ?? '',
    transcript: texts
      .filter(
        (text, i) =>
          texts.findIndex((t) => t.trim().toLowerCase() === text.trim().toLowerCase()) === i,
      )
      .join(' / '),
    retry: recheckFailed || texts.length > 1,
  };
}
