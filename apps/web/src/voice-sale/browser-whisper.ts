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

// A panel has one active request at a time. Cancellation destroys the worker and
// its in-flight buffers. The next recording can reload from the verified cache.
export async function openBrowserWhisper(
  lifetime: AbortSignal,
): Promise<WhisperIssue | (OnDeviceWhisperEngine & { bytes: number })> {
  if (!(await supportsGPU())) return 'gpu';
  if (!(await installed())) return 'missing';
  lifetime.throwIfAborted();
  let worker: Worker | undefined;
  function dispose() {
    worker?.terminate();
    worker = undefined;
  }
  lifetime.addEventListener('abort', dispose, { once: true });

  function request(data: { pcm: Float32Array; prompt: string } | null, signal: AbortSignal) {
    return new Promise<string>((resolve, reject) => {
      lifetime.throwIfAborted();
      signal.throwIfAborted();
      const active = (worker ??= new Worker(new URL('./whisper.worker.ts', import.meta.url), {
        type: 'module',
      }));
      const clear = () => {
        clearTimeout(timeout);
        active.onmessage = active.onerror = active.onmessageerror = null;
        lifetime.removeEventListener('abort', fail);
        signal.removeEventListener('abort', fail);
      };
      const fail = () => {
        clear();
        dispose();
        reject(new Error('Local Whisper stopped'));
      };
      const timeout = setTimeout(fail, 120_000);
      signal.addEventListener('abort', fail, { once: true });
      lifetime.addEventListener('abort', fail, { once: true });
      active.onerror = active.onmessageerror = fail;
      active.onmessage = ({ data: result }: MessageEvent<{ ok: boolean; text?: string }>) => {
        if (!result.ok) return fail();
        clear();
        resolve(result.text ?? '');
      };
      // Clone only the used samples. Capture owns and clears the original buffer.
      active.postMessage(data);
    });
  }

  await request(null, lifetime);
  return {
    bytes: MODEL_BYTES,
    async transcribe(pcm, prompt, signal) {
      if (!worker) await request(null, signal);
      return request({ pcm, prompt }, signal);
    },
  };
}
