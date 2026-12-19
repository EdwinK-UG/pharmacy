import { isTauriRuntime } from '../pwa.js';

/**
 * On-device speech input for Voice Sale (ADR-038).
 *
 * STRICT PRIVACY RULE:
 * - Uses browser `SpeechRecognition` ONLY with `processLocally = true`, after checking
 *   `SpeechRecognition.available({ langs: ['en-US'], processLocally: true })`.
 * - NEVER falls back to online browser recognition (that sends audio to a third party).
 * - Push-to-talk only, hard 30-second cap, never listens in the background.
 * - No audio is ever stored, uploaded, or logged.
 */

/**
 * Provider interface for speech input.
 *
 * `'cloud'` is reserved for a separate future PR if Edwin requests cloud speech:
 * any cloud speech provider MUST go through the licensed reader server (`apps/cloud-reader`)
 * with licence and device proof, explicit patient consent, zero server-side storage,
 * daily limits set by Edwin, and API keys held strictly as Cloudflare secrets.
 */
export type SpeechSource = 'typed' | 'on_device' | 'on_device_whisper' | 'cloud';

/** Local transcription using the verified model file installed on this computer. */
export interface OnDeviceWhisperEngine {
  /** Transcribes mono 16 kHz PCM in English. The prompt contains stock names. */
  transcribe(pcm: Float32Array, prompt: string, signal: AbortSignal): Promise<string>;
}

export type OnDeviceSpeechAvailability =
  | 'available'
  | 'downloadable'
  | 'downloading'
  | 'unavailable';

export const VOICE_UNAVAILABLE_MESSAGE =
  'Voice on this computer is unavailable. Type the order instead.';

export const VOICE_MAX_LISTEN_MS = 30_000;

export interface BrowserSpeechRecognitionAlternative {
  readonly transcript: string;
}

export interface BrowserSpeechRecognitionResult {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: BrowserSpeechRecognitionAlternative | undefined;
}

export interface BrowserSpeechRecognitionResultList {
  readonly length: number;
  readonly [index: number]: BrowserSpeechRecognitionResult | undefined;
}

export interface BrowserSpeechRecognitionEvent {
  readonly resultIndex: number;
  readonly results: BrowserSpeechRecognitionResultList;
}

export interface BrowserSpeechRecognitionErrorEvent {
  readonly error: string;
  readonly message?: string;
}

export interface BrowserSpeechRecognitionInstance {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  processLocally?: boolean;
  onresult: ((ev: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((ev: BrowserSpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export interface BrowserSpeechRecognitionConstructor {
  new (): BrowserSpeechRecognitionInstance;
  available?: (options: { langs: string[]; processLocally: boolean }) => Promise<string> | string;
  /** Asks the browser to download its own on-device language pack. Needs a click. */
  install?: (options: { langs: string[]; processLocally: boolean }) => Promise<boolean> | boolean;
}

function getSpeechRecognitionCtor(
  globalObj: unknown = typeof window !== 'undefined' ? window : undefined,
): BrowserSpeechRecognitionConstructor | null {
  if (!globalObj || typeof globalObj !== 'object') return null;
  const w = globalObj as {
    SpeechRecognition?: BrowserSpeechRecognitionConstructor;
    webkitSpeechRecognition?: BrowserSpeechRecognitionConstructor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/**
 * Checks whether strictly on-device (`processLocally: true`) speech recognition is available
 * or downloadable on this computer. Returns `'unavailable'` whenever the browser lacks the
 * on-device `available()` API — never assumes online recognition is usable.
 */
export async function checkOnDeviceSpeechAvailability(
  lang = 'en-US',
  globalObj?: unknown,
): Promise<OnDeviceSpeechAvailability> {
  const Ctor = getSpeechRecognitionCtor(globalObj);
  if (!Ctor || typeof Ctor.available !== 'function') {
    return 'unavailable';
  }
  try {
    const status = await Ctor.available({ langs: [lang], processLocally: true });
    if (status === 'available' || status === 'downloadable' || status === 'downloading') {
      return status;
    }
    return 'unavailable';
  } catch {
    return 'unavailable';
  }
}

/** True when this browser can download its own local language pack on request. */
export function canInstallOnDeviceSpeechPack(globalObj?: unknown): boolean {
  const Ctor = getSpeechRecognitionCtor(globalObj);
  return !!Ctor && typeof Ctor.install === 'function' && typeof Ctor.available === 'function';
}

/**
 * Asks the browser to download its local English speech pack, then checks availability again.
 * Call it straight from a click: the browser needs that gesture. Only the browser's own pack is
 * downloaded. No audio or order text is sent, and recognition stays `processLocally: true`.
 */
export function installOnDeviceSpeechPack(
  lang = 'en-US',
  globalObj?: unknown,
): Promise<OnDeviceSpeechAvailability | 'unsupported'> {
  const Ctor = getSpeechRecognitionCtor(globalObj);
  if (!Ctor || typeof Ctor.install !== 'function' || typeof Ctor.available !== 'function') {
    return Promise.resolve('unsupported');
  }
  let started: Promise<boolean> | boolean;
  try {
    // Called synchronously so the click still counts as the user's gesture.
    started = Ctor.install({ langs: [lang], processLocally: true });
  } catch {
    return Promise.resolve('unavailable');
  }
  return Promise.resolve(started)
    .catch(() => false)
    .then(() => checkOnDeviceSpeechAvailability(lang, globalObj));
}

export interface SpeechSessionHandle {
  /** Release push-to-talk and deliver the final transcript. */
  finish: () => void;
  /** Cancel capture and suppress any result still in flight. */
  stop: () => void;
}

export type DesktopModelStatus =
  | { state: 'missing' | 'invalid' | 'unavailable' | 'unsupportedCpu' }
  | { state: 'ready'; bytes: number; sha256: string };

export type WhisperIssue = 'gpu' | 'missing' | 'load';

export function whisperNotice(issue: WhisperIssue, browserReady: boolean) {
  const reason = {
    gpu: 'WebGPU with FP16 unavailable',
    missing: 'Download Whisper in Voice sale settings',
    load: 'Whisper could not load',
  }[issue];
  return reason + (browserReady ? '. Using local browser speech.' : '. Type the order instead.');
}

export type SpeechEngine =
  | {
      source: 'on_device_whisper';
      model: { state: 'ready'; bytes: number };
      browserWhisper?: boolean;
      /** Recordings go to cloud speech first (ADR-038 §2.3); `localFallback` hears them if it fails. */
      cloud?: { localFallback: boolean };
      start: typeof import('./desktop-speech.js').startWhisperSpeech;
    }
  | {
      source: 'on_device' | 'typed';
      browser: OnDeviceSpeechAvailability;
      model: DesktopModelStatus;
      whisperIssue?: WhisperIssue;
      notice?: string;
    };

export interface CloudSpeechChoice {
  options: import('./cloud-speech.js').CloudSpeechOptions;
  /** Shows the one line said when the cloud couldn't hear a recording. */
  onFallback: (line: string) => void;
}

export async function chooseSpeechEngine(
  globalObj?: unknown,
  browserOverride?: OnDeviceSpeechAvailability,
  opts: { skipWhisper?: boolean; browserTest?: AbortSignal; cloud?: CloudSpeechChoice } = {},
): Promise<SpeechEngine> {
  const local = await chooseLocalSpeechEngine(globalObj, browserOverride, opts);
  // Cloud speech, when the owner chose it here: the local engine (if any) hears a recording the
  // cloud couldn't. A fallback after a failure (skipWhisper) never goes back to the cloud.
  if (!opts.cloud || opts.skipWhisper) return local;
  const cloudModule = await import('./cloud-speech.js');
  const desktop = await import('./desktop-speech.js');
  const localEngine =
    local.source === 'on_device_whisper'
      ? local.browserWhisper
        ? (local.engine ?? null)
        : desktop.desktopWhisper
      : null;
  const engine = cloudModule.cloudSpeechEngine(
    opts.cloud.options,
    localEngine,
    opts.cloud.onFallback,
  );
  return {
    source: 'on_device_whisper',
    model: { state: 'ready', bytes: 0 },
    cloud: { localFallback: !!localEngine },
    start: (options) => desktop.startWhisperSpeech(options, engine),
  };
}

async function chooseLocalSpeechEngine(
  globalObj: unknown,
  browserOverride: OnDeviceSpeechAvailability | undefined,
  { skipWhisper, browserTest }: { skipWhisper?: boolean; browserTest?: AbortSignal },
): Promise<SpeechEngine & { engine?: OnDeviceWhisperEngine }> {
  let model: DesktopModelStatus = { state: 'unavailable' };
  if (!skipWhisper && isTauriRuntime()) {
    try {
      const desktop = await import('./desktop-speech.js');
      model = await desktop.desktopModelStatus();
      if (model.state === 'ready') {
        return { source: 'on_device_whisper', model, start: desktop.startWhisperSpeech };
      }
    } catch {
      // An older or unavailable desktop engine leaves local browser speech and typing available.
    }
  }
  let issue: WhisperIssue | undefined;
  if (browserTest && !skipWhisper && !isTauriRuntime()) {
    try {
      const { openBrowserWhisper } = await import('./browser-whisper.js');
      const engine = await openBrowserWhisper(browserTest);
      if (typeof engine !== 'string') {
        const { startWhisperSpeech } = await import('./desktop-speech.js');
        return {
          source: 'on_device_whisper',
          browserWhisper: true,
          model: { state: 'ready', bytes: engine.bytes },
          engine,
          start: (options) => startWhisperSpeech(options, engine),
        };
      }
      issue = engine;
    } catch {
      issue = 'load';
    }
  }
  const browser = browserOverride ?? (await checkOnDeviceSpeechAvailability('en-US', globalObj));
  return {
    source: browser === 'available' ? 'on_device' : 'typed',
    browser,
    model,
    ...(issue
      ? { whisperIssue: issue, notice: whisperNotice(issue, browser === 'available') }
      : {}),
  };
}

export interface StartOnDeviceSpeechOptions {
  lang?: string;
  maxListenMs?: number;
  globalObj?: unknown;
  onProcessing?: () => void;
  onTranscript: (text: string, isFinal: boolean) => void;
  onEnd: () => void;
  onError: (message: string) => void;
}

/**
 * Starts a single push-to-talk on-device speech recognition session.
 * Refuses to start if `processLocally = true` cannot be enforced.
 * Automatically stops after `maxListenMs` (default 30 seconds).
 */
export function startOnDeviceSpeech(
  options: StartOnDeviceSpeechOptions,
): SpeechSessionHandle | null {
  const Ctor = getSpeechRecognitionCtor(options.globalObj);
  if (!Ctor || typeof Ctor.available !== 'function') {
    options.onError(VOICE_UNAVAILABLE_MESSAGE);
    return null;
  }

  let rec: BrowserSpeechRecognitionInstance;
  try {
    rec = new Ctor();
  } catch {
    options.onError(VOICE_UNAVAILABLE_MESSAGE);
    return null;
  }

  // Strictly require on-device recognition. Never fall back to online recognition.
  try {
    if (!('processLocally' in rec)) {
      options.onError(VOICE_UNAVAILABLE_MESSAGE);
      return null;
    }
    rec.processLocally = true;
    if (rec.processLocally !== true) {
      options.onError(VOICE_UNAVAILABLE_MESSAGE);
      return null;
    }
  } catch {
    options.onError(VOICE_UNAVAILABLE_MESSAGE);
    return null;
  }

  rec.lang = options.lang ?? 'en-US';
  // Keep listening through pauses until the person taps stop or releases the button.
  rec.continuous = true;
  rec.interimResults = false;
  // A result may be followed by cancellation or an error. Publish only at a clean end.
  let finalText = '';
  rec.maxAlternatives = 1;

  let stopped = false;
  let finishing = false;
  let timer: ReturnType<typeof setTimeout>;
  const detach = () => {
    clearTimeout(timer);
    finalText = '';
    rec.onresult = null;
    rec.onerror = null;
    rec.onend = null;
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    detach();
    try {
      rec.abort();
    } catch {
      // The recognizer may already have ended.
    }
  };
  const finish = () => {
    if (stopped || finishing) return;
    finishing = true;
    options.onProcessing?.();
    clearTimeout(timer);
    timer = setTimeout(() => {
      stop();
      options.onEnd();
    }, 3000);
    try {
      rec.stop();
    } catch {
      stop();
      options.onEnd();
    }
  };
  timer = setTimeout(finish, options.maxListenMs ?? VOICE_MAX_LISTEN_MS);

  rec.onresult = (ev) => {
    if (stopped) return;
    let combined = '';
    let allFinal = true;
    for (let i = 0; i < ev.results.length; i += 1) {
      const res = ev.results[i];
      if (!res) continue;
      if (!res.isFinal) allFinal = false;
      const alt = res[0];
      if (alt?.transcript) {
        combined += (combined ? ' ' : '') + alt.transcript.trim();
      }
    }
    finalText = allFinal ? combined : '';
  };

  rec.onerror = (ev) => {
    if (stopped) return;
    stopped = true;
    detach();
    if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
      options.onError('Microphone permission was denied. Allow the microphone or type instead.');
    } else if (ev.error === 'no-speech') {
      options.onError('No speech heard. Try again or type instead.');
    } else if (ev.error === 'aborted') {
      // Normal when stopped early
    } else {
      options.onError(`Voice recognition stopped (${ev.error}). Type instead.`);
    }
    options.onEnd();
  };

  rec.onend = () => {
    if (stopped) return;
    stopped = true;
    const text = finalText;
    detach();
    if (text) options.onTranscript(text, true);
    options.onEnd();
  };

  try {
    rec.start();
  } catch {
    stop();
    options.onError(VOICE_UNAVAILABLE_MESSAGE);
    return null;
  }

  return { finish, stop };
}
