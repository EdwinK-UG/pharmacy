/**
 * On-device speech input for Voice Sale Version 1 (ADR-038).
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

/** Desktop transcription using the verified model file installed on this computer. */
export interface OnDeviceWhisperEngine {
  /** Transcribes mono 16 kHz PCM in English. The prompt contains stock names. */
  transcribe(pcm: Float32Array, prompt: string): Promise<string>;
}

export type OnDeviceSpeechAvailability =
  | 'available'
  | 'downloadable'
  | 'downloading'
  | 'unavailable';

export const VOICE_UNAVAILABLE_MESSAGE =
  "Voice on this computer is not available yet. Type, or use your keyboard's voice typing.";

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
  install?: (options: { langs: string[] }) => Promise<boolean> | boolean;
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

/**
 * Triggers on-device language pack installation after an explicit user/owner tap.
 */
export async function installOnDeviceSpeechPack(
  lang = 'en-US',
  globalObj?: unknown,
): Promise<boolean> {
  const Ctor = getSpeechRecognitionCtor(globalObj);
  if (!Ctor || typeof Ctor.install !== 'function') {
    return false;
  }
  try {
    return Boolean(await Ctor.install({ langs: [lang] }));
  } catch {
    return false;
  }
}

export interface SpeechSessionHandle {
  stop: () => void;
}

export interface StartOnDeviceSpeechOptions {
  lang?: string;
  maxListenMs?: number;
  globalObj?: unknown;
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
  rec.processLocally = true;
  if (rec.processLocally !== true) {
    options.onError(VOICE_UNAVAILABLE_MESSAGE);
    return null;
  }

  rec.lang = options.lang ?? 'en-US';
  rec.continuous = false;
  rec.interimResults = true;
  rec.maxAlternatives = 1;

  let stopped = false;
  const timer = setTimeout(() => {
    if (!stopped) {
      stopped = true;
      try {
        rec.stop();
      } catch {
        // ignore
      }
    }
  }, options.maxListenMs ?? VOICE_MAX_LISTEN_MS);

  const cleanupTimer = () => {
    clearTimeout(timer);
  };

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
    if (combined) {
      options.onTranscript(combined, allFinal);
    }
  };

  rec.onerror = (ev) => {
    cleanupTimer();
    if (stopped) return;
    stopped = true;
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
    cleanupTimer();
    if (!stopped) {
      stopped = true;
    }
    options.onEnd();
  };

  try {
    rec.start();
  } catch {
    cleanupTimer();
    stopped = true;
    options.onError(VOICE_UNAVAILABLE_MESSAGE);
    return null;
  }

  return {
    stop() {
      cleanupTimer();
      if (stopped) return;
      stopped = true;
      rec.onresult = null;
      rec.onerror = null;
      try {
        rec.stop();
      } catch {
        try {
          rec.abort();
        } catch {
          // ignore
        }
      }
    },
  };
}
