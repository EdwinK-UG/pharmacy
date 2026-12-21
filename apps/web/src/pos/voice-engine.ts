import type * as Whisper from '@fugood/node-whisper-wasm';
const cacheName = 'dawa-voice-small-en-v1';
const modelPath = () => new URL('/voice-v1/ggml-small.en-q5_0.bin', location.href).href;
let engine: Promise<Whisper.WhisperContext> | undefined;
let runtime: typeof Whisper | undefined;
const nativeHost = 'http://127.0.0.1:18796';
export async function nativeReady() {
  try {
    const r = await fetch(nativeHost + '/ready', {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(4000),
    });
    return r.ok && (await r.text()) === 'dawa-native-1';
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
export async function recognize(blob: Blob, native = false, retry = false) {
  const context = new OfflineAudioContext(1, 1, 16000);
  const pcm = await context.decodeAudioData(await blob.arrayBuffer());
  const data = speechWindow(pcm.getChannelData(0));
  if (data.length < 4800 || !data.some((v) => Math.abs(v) > 0.01))
    throw Error('No clear speech. Try again.');
  if (native) {
    const r = await fetch(nativeHost + (retry ? '/orders/plain' : '/orders'), {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Int16Array.from(data, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32768)))),
      signal: AbortSignal.timeout(90000),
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
  const model = await warm();
  const result = await model.transcribeData(data, {
    language: 'en',
    audioCtx: audioFrames(data.length),
    temperature: 0,
    bestOf: 1,
    prompt: retry
      ? ''
      : 'Pharmacy orders. Quantities, tablets, capsules, strips, bottles, tubes and vials.',
  }).promise;
  if (!result.result.trim()) throw Error('No orders heard. Try again.');
  return result.result.trim();
}
