import { installed, MODEL_BYTES } from './whisper-cache.js';
import type { OnDeviceWhisperEngine, WhisperIssue } from './speech.js';

async function supportsGPU() {
  try {
    type Adapter = {
      info?: { isFallbackAdapter?: boolean };
      features: { has(name: string): boolean };
    };
    const { gpu } = navigator as Navigator & {
      gpu?: { requestAdapter(): Promise<Adapter | null> };
    };
    const adapter = await gpu?.requestAdapter();
    return adapter && !adapter.info?.isFallbackAdapter && adapter.features.has('shader-f16');
  } catch {
    return false;
  }
}

/**
 * The loaded model stays in its worker for a while after the panel closes, so reopening Voice
 * sale doesn't load about 950 MB into the GPU again. The worker holds only model weights:
 * every recording's samples are cleared after use. An idle worker is ended after this long.
 */
export const WHISPER_IDLE_MS = 10 * 60_000;

let shared: { worker: Worker; loaded: boolean } | undefined;
let busy = false;
let idleTimer: ReturnType<typeof setTimeout> | undefined;

function endWorker() {
  clearTimeout(idleTimer);
  idleTimer = undefined;
  shared?.worker.terminate();
  shared = undefined;
  busy = false;
}

/** Ends the shared worker now (tests, and a future sign-out hook). */
export const endBrowserWhisper = endWorker;

function keepForAWhile() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(endWorker, WHISPER_IDLE_MS);
}

// A panel has one active request at a time. Cancelling a request ends the worker and its
// in-flight buffers; the next recording reloads from the verified cache. Closing the panel
// keeps an idle, loaded worker for WHISPER_IDLE_MS.
export async function openBrowserWhisper(
  lifetime: AbortSignal,
): Promise<WhisperIssue | (OnDeviceWhisperEngine & { bytes: number })> {
  if (!(await supportsGPU())) return 'gpu';
  if (!(await installed())) return 'missing';
  lifetime.throwIfAborted();
  clearTimeout(idleTimer);
  // An in-flight request ends its worker itself (see fail below).
  lifetime.addEventListener('abort', () => busy || keepForAWhile(), { once: true });

  function request(data: { pcm: Float32Array; prompt: string } | null, signal: AbortSignal) {
    return new Promise<string>((resolve, reject) => {
      lifetime.throwIfAborted();
      signal.throwIfAborted();
      shared ??= {
        worker: new Worker(new URL('./whisper.worker.ts', import.meta.url), { type: 'module' }),
        loaded: false,
      };
      const current = shared;
      const active = current.worker;
      busy = true;
      const clear = () => {
        clearTimeout(timeout);
        busy = false;
        active.onmessage = active.onerror = active.onmessageerror = null;
        lifetime.removeEventListener('abort', fail);
        signal.removeEventListener('abort', fail);
      };
      const fail = () => {
        clear();
        if (shared === current) endWorker();
        else active.terminate();
        reject(new Error('Local Whisper stopped'));
      };
      const timeout = setTimeout(fail, 120_000);
      signal.addEventListener('abort', fail, { once: true });
      lifetime.addEventListener('abort', fail, { once: true });
      active.onerror = active.onmessageerror = fail;
      active.onmessage = ({ data: result }: MessageEvent<{ ok: boolean; text?: string }>) => {
        if (!result.ok) return fail();
        clear();
        if (data === null) current.loaded = true;
        resolve(result.text ?? '');
      };
      // Clone only the used samples. Capture owns and clears the original buffer.
      active.postMessage(data);
    });
  }

  const load = async (signal: AbortSignal) => {
    if (!shared?.loaded) await request(null, signal);
  };
  await load(lifetime);
  return {
    bytes: MODEL_BYTES,
    transcribe(pcm, prompt, signal) {
      return shared?.loaded
        ? request({ pcm, prompt }, signal)
        : load(signal).then(() => request({ pcm, prompt }, signal));
    },
  };
}
