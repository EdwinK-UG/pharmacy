import { microphoneError } from '../ui/microphone-error.js';
import { quantityGrammar } from './quantity.js';
import { createOcrClient } from '../ocr/ocr-client.js';
import { prepareImage, toLines } from '../packscan/pack-ocr.js';
import { type Field, grammar, printedFields } from './fields.js';

const root = '/label-speech/en015-b2/';
const speechUnavailable = 'Speech unavailable. Prepare the local model or type the printed value.';
interface Recognizer {
  on(event: 'result', fn: (r: { result: { text?: string } }) => void): void;
  on(event: 'error', fn: () => void): void;
  acceptWaveformFloat(input: Float32Array, sampleRate: number): void;
  retrieveFinalResult(): void;
  remove(): void;
}
interface Model {
  KaldiRecognizer: new (rate: number, grammar: string) => Recognizer;
  terminate(): void;
  on(event: 'load', fn: (message: { result: boolean }) => void): void;
  on(event: 'error', fn: () => void): void;
}
interface Runtime {
  Model: new (url: string, logLevel: number) => Model;
}
const runtime = () => (window as Window & { Vosk?: Runtime }).Vosk;
let library: Promise<Runtime> | undefined;
function loadLibrary() {
  if (!library) {
    library = new Promise<Runtime>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = root + 'vosk.js';
      script.onload = () => {
        const v = runtime();
        if (v) resolve(v);
        else reject(new Error(speechUnavailable));
      };
      script.onerror = () => reject(new Error(speechUnavailable));
      document.head.appendChild(script);
    }).catch((e: unknown) => {
      library = undefined;
      throw e;
    });
  }
  return library;
}
const stopped = () => new Error('Interrupted. Please try again.');
export function bounded<T>(task: Promise<T>, signal: AbortSignal, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const clean = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    };
    const abort = () => {
      clean();
      reject(stopped());
    };
    const timer = setTimeout(() => {
      clean();
      reject(new Error('The local reader timed out. Retry or use the keyboard.'));
    }, ms);
    task.then(
      (value) => {
        clean();
        resolve(value);
      },
      (error) => {
        clean();
        reject(error);
      },
    );
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}
// Each dialog owns the readers it creates. Never terminate the invoice reader.
export async function inspectLabel(file: Blob, signal: AbortSignal) {
  const reader = createOcrClient();
  try {
    const image = await bounded(prepareImage(file, 'plain'), signal, 15000);
    const items = await bounded(reader.readText(image), signal, 45000);
    return printedFields(toLines(items));
  } finally {
    reader.dispose();
  }
}
async function loadModel(signal: AbortSignal) {
  const Vosk = await bounded(loadLibrary(), signal, 25000);
  signal.throwIfAborted();
  const model = new Vosk.Model(new URL(root + 'english.tar.gz', location.href).href, -1);
  try {
    await bounded(
      new Promise<void>((resolve, reject) => {
        model.on('load', (event) =>
          event.result ? resolve() : reject(new Error(speechUnavailable)),
        );
        model.on('error', () => reject(new Error(speechUnavailable)));
      }),
      signal,
      90000,
    );
    return model;
  } catch (error) {
    model.terminate();
    throw error;
  }
}
export async function prepareLocal(signal: AbortSignal) {
  const canvas = document.createElement('canvas');
  canvas.width = 420;
  canvas.height = 120;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Image support missing.');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, 420, 120);
  ctx.fillStyle = 'black';
  ctx.font = '36px sans-serif';
  ctx.fillText('LOT  TEST01', 28, 70);
  const test = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Image support missing.')))),
  );
  await inspectLabel(test, signal);
  const model = await loadModel(signal);
  model.terminate();
}
export async function prepareSpeech(signal: AbortSignal) {
  const model = await loadModel(signal);
  model.terminate();
}

export async function transcribe(
  field: Field | 'quantity' | readonly string[],
  pcm: Float32Array,
  signal: AbortSignal,
) {
  if (pcm.length < 3200 || pcm.length > 16000 * (typeof field === 'string' ? 12 : 25))
    throw new Error('Try a short phrase again.');
  const model = await loadModel(signal);
  try {
    signal.throwIfAborted();
    const recognizer = new model.KaldiRecognizer(
      16000,
      JSON.stringify(
        typeof field !== 'string' ? field : field === 'quantity' ? quantityGrammar : grammar(field),
      ),
    );
    try {
      return await bounded(
        new Promise<string>((resolve, reject) => {
          recognizer.on('result', (msg) => resolve(msg.result.text ?? ''));
          recognizer.on('error', () => reject(new Error(speechUnavailable)));
          recognizer.acceptWaveformFloat(pcm, 16000);
          recognizer.retrieveFinalResult();
        }),
        signal,
        typeof field === 'string' ? 15000 : 45000,
      );
    } finally {
      recognizer.remove();
    }
  } finally {
    model.terminate();
  }
}
export async function record(
  signal: AbortSignal,
  started: (stop: () => void) => void,
  fullLine = false,
) {
  if (!navigator.mediaDevices?.getUserMedia)
    throw new Error('Microphone unavailable. Use a secure browser or type the value.');
  const ctx = new AudioContext({ sampleRate: 16000 });
  let media: MediaStream | null = null;
  let node: ScriptProcessorNode | undefined;
  let finished = false;
  const chunks: Float32Array[] = [];
  let timer: number | undefined;
  try {
    await bounded(ctx.resume(), signal, 10000);
    const request = navigator.mediaDevices
      .getUserMedia({ audio: { channelCount: 1, echoCancellation: true } })
      .catch((e: unknown) => {
        throw microphoneError(e);
      });
    void request.then(
      (stream) => {
        if (finished || signal.aborted) stream.getTracks().forEach((t) => t.stop());
        else media = stream;
      },
      () => {},
    );
    const stream = await bounded(request, signal, 30000);
    signal.throwIfAborted();
    if (document.hidden || ctx.sampleRate !== 16000) throw stopped();
    const source = ctx.createMediaStreamSource(stream);
    node = ctx.createScriptProcessor(1024, 1, 1);
    node.onaudioprocess = (e) => {
      if (!finished && chunks.length < (fullLine ? 390 : 185))
        chunks.push(e.inputBuffer.getChannelData(0).slice());
    };
    source.connect(node);
    node.connect(ctx.destination);
    await bounded(
      new Promise<void>((resolve, reject) => {
        timer = window.setTimeout(
          () => reject(new Error('Time limit reached. Repeat and tap Stop.')),
          fullLine ? 24000 : 10500,
        );
        stream
          .getAudioTracks()[0]
          ?.addEventListener('ended', () => reject(stopped()), { once: true });
        started(resolve);
      }),
      signal,
      fullLine ? 26000 : 12000,
    );
    const samples = new Float32Array(chunks.length * 1024);
    chunks.forEach((v, i) => samples.set(v, i * 1024));
    return samples;
  } finally {
    finished = true;
    window.clearTimeout(timer);
    if (node) {
      node.disconnect();
      node.onaudioprocess = null;
    }
    const release: MediaStream | null = media as MediaStream | null;
    release?.getTracks().forEach((t) => t.stop());
    void ctx.close();
  }
}
