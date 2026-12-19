// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserWhisperOn, voiceSaleExperimentOn } from '../guided-sale/flag.js';
import { chooseSpeechEngine } from './speech.js';
import { WHISPER_IDLE_MS, endBrowserWhisper, openBrowserWhisper } from './browser-whisper.js';
import { installed, MODEL_BYTES } from './whisper-cache.js';

vi.mock('./whisper-cache.js', () => ({ installed: vi.fn(), MODEL_BYTES: 954562154 }));

function setup(ready = true) {
  const terminate = vi.fn();
  const adapter = vi.fn(async () => ({ features: new Set(['shader-f16']) }));
  const messages: unknown[] = [];
  vi.stubGlobal('navigator', { gpu: { requestAdapter: adapter } });
  vi.mocked(installed).mockResolvedValue(true);
  vi.stubGlobal(
    'Worker',
    class {
      terminate = terminate;
      onmessage?: (event: { data: { ok: boolean } }) => void;
      postMessage(message: unknown) {
        messages.push(message);
        if (message === null) queueMicrotask(() => this.onmessage?.({ data: { ok: ready } }));
      }
    },
  );
  return { adapter, terminate, messages };
}

afterEach(() => {
  endBrowserWhisper();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  window.history.replaceState({}, '', '/');
  window.localStorage.clear();
});

describe('owner browser Whisper experiment', () => {
  it('requires the current URL and owner, and never persists the switch', async () => {
    window.history.replaceState({}, '', '/?experiments=whisper-browser');
    expect(browserWhisperOn('dispenser')).toBe(false);
    expect(browserWhisperOn('owner')).toBe(true);
    expect(voiceSaleExperimentOn()).toBe(false);
    expect(window.localStorage.getItem('dawa.experiments')).toBeNull();
    window.history.replaceState({}, '', '/');
    expect(browserWhisperOn('owner')).toBe(false);
    const { adapter } = setup();
    expect((await chooseSpeechEngine({}, 'available')).source).toBe('on_device');
    expect(adapter).not.toHaveBeenCalled();
  });

  it('selects a loaded worker before Chrome, keeps it for a reopen and ends it when idle', async () => {
    const { terminate, messages } = setup();
    const lifetime = new AbortController();
    const engine = await chooseSpeechEngine({}, 'available', { browserTest: lifetime.signal });
    expect(engine).toMatchObject({
      source: 'on_device_whisper',
      browserWhisper: true,
      model: { bytes: MODEL_BYTES },
    });
    vi.useFakeTimers();
    lifetime.abort();
    expect(terminate).not.toHaveBeenCalled();
    // Reopening the panel soon reuses the loaded model without loading it again.
    const reopen = new AbortController();
    vi.useRealTimers();
    expect(await openBrowserWhisper(reopen.signal)).toMatchObject({ bytes: MODEL_BYTES });
    expect(messages).toEqual([null]);
    vi.useFakeTimers();
    reopen.abort();
    vi.advanceTimersByTime(WHISPER_IDLE_MS - 1);
    expect(terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(terminate).toHaveBeenCalledOnce();
  });

  it('falls back to strictly local Chrome without WebGPU, or typing without the local pack', async () => {
    vi.stubGlobal('navigator', {});
    const available = vi.fn(async () => 'available');
    const options = { browserTest: new AbortController().signal };
    expect(
      await chooseSpeechEngine({ SpeechRecognition: { available } }, undefined, options),
    ).toMatchObject({
      source: 'on_device',
      notice: expect.stringContaining('WebGPU'),
    });
    expect(available).toHaveBeenCalledWith({ langs: ['en-US'], processLocally: true });
    expect((await chooseSpeechEngine({}, undefined, options)).source).toBe('typed');
    expect(installed).not.toHaveBeenCalled();
  });

  it('never fetches a missing model and discards a failed worker before fallback', async () => {
    const { terminate, messages } = setup(false);
    const options = { browserTest: new AbortController().signal };
    vi.mocked(installed).mockResolvedValueOnce(false);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(await chooseSpeechEngine({}, 'available', options)).toMatchObject({
      source: 'on_device',
      whisperIssue: 'missing',
    });
    expect(messages).toEqual([]);
    expect(await chooseSpeechEngine({}, 'available', options)).toMatchObject({
      source: 'on_device',
      whisperIssue: 'load',
    });
    expect(messages).toEqual([null]);
    expect(terminate).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('passes stock hints only to the worker and terminates in-flight transcription on discard', async () => {
    const { terminate, messages } = setup();
    const lifetime = new AbortController();
    const engine = await openBrowserWhisper(lifetime.signal);
    if (typeof engine === 'string') throw new Error('expected Whisper');
    const abort = new AbortController();
    const pcm = new Float32Array([0.2]);
    const text = engine.transcribe(pcm, 'Panadol.', abort.signal);
    expect(messages[1]).toEqual({ pcm, prompt: 'Panadol.' });
    abort.abort();
    await expect(text).rejects.toThrow();
    expect(terminate).toHaveBeenCalledOnce();
    lifetime.abort();
  });
});
