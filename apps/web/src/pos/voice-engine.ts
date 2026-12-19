import type * as Whisper from '@fugood/node-whisper-wasm';
const cacheName = 'dawa-voice-small-en-v1';
const modelPath = () => new URL('/voice-v1/ggml-small.en-q5_0.bin', location.href).href;
let engine: Promise<Whisper.WhisperContext> | undefined;
let runtime: typeof Whisper | undefined;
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
export async function recognize(blob: Blob) {
  const context = new OfflineAudioContext(1, 1, 16000);
  const pcm = await context.decodeAudioData(await blob.arrayBuffer());
  const data = pcm.getChannelData(0);
  if (data.length < 4800 || !data.some((v) => Math.abs(v) > 0.01))
    throw Error('No clear speech. Try again.');
  const model = await warm();
  const result = await model.transcribeData(data, {
    language: 'en',
    audioCtx: 'auto',
    temperature: 0,
    bestOf: 1,
    prompt: 'Pharmacy orders. Quantities, tablets, capsules, strips, bottles, tubes and vials.',
  }).promise;
  if (!result.result.trim()) throw Error('No orders heard. Try again.');
  return result.result.trim();
}
