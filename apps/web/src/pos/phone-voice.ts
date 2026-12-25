import { getTauriInvoke } from '../db/client.js';

/**
 * Voice Sale in the Android phone app. The shared voice code asks its engine with `fetch`, at one
 * fixed address on this computer. On a phone the engine is inside the app (VoiceService.kt), so a
 * call to that one address goes to the shell instead. The shared code does not know the difference.
 */
const ENGINE = 'http://127.0.0.1:18796';
const SWITCH = 'dawa.voice.phone';
/**
 * For support: 'off' keeps the speech model small in memory, which is slower, and 'on' makes it large.
 * Without it the engine looks at the phone's memory (apps/voice/android/wide.h), and stays small once
 * Android had to end it (VoiceLine.kt). The engine takes it over when it loads the model next.
 */
const WIDE = 'dawa.voice.wide';

function room(): string {
  try {
    const wanted = localStorage.getItem(WIDE);
    return wanted === 'on' ? 'wide' : wanted === 'off' ? 'narrow' : '';
  } catch {
    return '';
  }
}

/** The owner's switch for this phone. Off until someone turns it on. */
export function phoneVoiceOn(): boolean {
  try {
    return localStorage.getItem(SWITCH) === 'on';
  } catch {
    return false;
  }
}

export function setPhoneVoice(on: boolean): void {
  if (on) localStorage.setItem(SWITCH, 'on');
  else localStorage.removeItem(SWITCH);
}

/** The fixed words the shell answers with (VoiceLine.kt, PhonePlugin.kt). */
const REASONS: Record<string, string> = {
  processor: 'Voice sale needs a phone with a 64-bit processor. This phone has a 32-bit one.',
  missing: 'This app was built without Voice sale.',
  smallPhone: 'Voice sale needs a phone with at least 3 GB of memory.',
  busyPhone: 'This phone is short of memory now. Close other apps, then try again.',
  microphone: 'Allow the microphone for this app in the phone’s settings, then try again.',
  stopped:
    'Voice sale stopped. The phone may be short of memory. Close other apps, then try again.',
  slow: 'This phone took too long to read that. Say fewer medicines at a time, or type them.',
};
const words = (reason: string) => REASONS[reason] ?? 'Voice sale could not start. Try again.';

interface Answer {
  reason?: string;
  status?: number;
  search?: boolean;
  stop?: boolean;
  body?: string;
}

function shell<T extends { reason?: string }>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const invoke = getTauriInvoke();
  if (!invoke) return Promise.reject(new Error(words('missing')));
  return invoke<T>(command, args);
}

function base64(body: BodyInit | null | undefined): string {
  if (!body) return '';
  const bytes =
    typeof body === 'string'
      ? new TextEncoder().encode(body)
      : ArrayBuffer.isView(body)
        ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
        : null;
  if (!bytes) throw new TypeError('Not a recording or a question to the voice engine');
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** Android's own window for the microphone hides the page for a moment. */
function visible(): Promise<void> {
  if (!document.hidden) return Promise.resolve();
  return new Promise((done) => {
    const look = () => {
      if (document.hidden) return;
      document.removeEventListener('visibilitychange', look);
      done();
    };
    document.addEventListener('visibilitychange', look);
  });
}

let onProblem: ((problem: string) => void) | undefined;

/** The shared code's own limit for one call. The shell has a shorter one, so this is the last resort. */
function givenUp(signal: AbortSignal): Promise<never> {
  return new Promise((_, no) => {
    const stop = () => no(new Error(words('slow')));
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}

async function engine(path: string, init: RequestInit = {}): Promise<Response> {
  const call = shell<Answer>('phone_voice', {
    path,
    hint: new Headers(init.headers).get('X-Dawa-Hint') ?? room(),
    data: base64(init.body),
  });
  const answer = await (init.signal ? Promise.race([call, givenUp(init.signal)]) : call);
  if (answer.reason) throw new Error(words(answer.reason));
  // The answer to "stop reading" has no text, and then the browser wants none at all.
  return new Response(answer.body || null, {
    status: answer.status ?? 500,
    headers: {
      ...(answer.search && { 'X-Dawa-Search': '1' }),
      ...(answer.stop && { 'X-Dawa-Stop': '1' }),
    },
  });
}

/** Settles when the engine has answered the recording it was given last. */
let reading: Promise<unknown> = Promise.resolve();

function read(init?: RequestInit): Promise<Response> {
  const answer = engine('/orders', init);
  reading = answer.catch(() => undefined);
  return answer;
}

/**
 * Drops the reading that is going on. Each call finds its own way to the engine, and a recording is
 * larger than this word. One that arrives before its recording does nothing, so it is said again
 * until the reading has ended. The shared code sends the next recording after that.
 */
async function stopReading(init: RequestInit = {}): Promise<Response> {
  const ended = reading.then(() => true);
  for (;;) {
    const answer = await engine('/orders/stop', init);
    const soon = new Promise<false>((done) => window.setTimeout(() => done(false), 250));
    if ((await Promise.race([ended, soon])) || init.signal?.aborted) return answer;
  }
}

/** The talk button asks this first: the phone has room, and the microphone is allowed. */
async function start(): Promise<Response> {
  try {
    for (const command of ['phone_voice_problem', 'phone_voice_microphone']) {
      const { reason } = await shell(command);
      if (reason) throw new Error(words(reason));
    }
    await visible();
    // Without the shared code's signal: its 4 seconds do not allow for the microphone question.
    const ready = await engine('/ready');
    if (!ready.ok) throw new Error(words('stopped'));
    return ready;
  } catch (err) {
    // Without an engine the shared screen would ask for a model file, which is for computers.
    onProblem?.(err instanceof Error ? err.message : words(''));
    throw err;
  }
}

let connected = false;

/** Call while the Sell screen is open. `problem` closes Voice sale and says why, before any talking. */
export function connectPhoneVoice(problem: (text: string) => void): () => void {
  onProblem = problem;
  if (!connected) {
    connected = true;
    const network = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (typeof input !== 'string' || !input.startsWith(`${ENGINE}/`)) return network(input, init);
      const path = input.slice(ENGINE.length);
      if (path === '/ready') return start();
      if (path === '/orders') return read(init);
      return path === '/orders/stop' ? stopReading(init) : engine(path, init);
    };
  }
  return () => {
    if (onProblem === problem) onProblem = undefined;
  };
}

/** What a short order is read as: the shared code fills every recording up to this length. */
const SHORT_ORDER = Math.round(8.72 * 16000);
/** Above this, typing is quicker than waiting. */
export const TOO_SLOW_SECONDS = 20;

/** Loading the model and the first order together. A phone that needs longer is far too slow. */
const FIRST_LIMIT_MS = 60_000;

/**
 * Runs the engine twice on silence, to see that it works here and how long a short order takes at
 * least: an order that must be checked against the stock takes longer. Stops when `active` says that
 * nobody waits for the answer any more.
 */
export async function checkPhoneVoice(
  active: () => boolean = () => true,
  now: () => number = () => performance.now(),
  limit = FIRST_LIMIT_MS,
): Promise<{ seconds: number }> {
  const { reason } = await shell('phone_voice_problem');
  if (reason) throw new Error(words(reason));
  const read = async () => {
    const answer = await engine('/orders', { body: new Int16Array(SHORT_ORDER) });
    if (answer.status === 429)
      throw new Error('The last check is still finishing. Try again in a minute.');
    if (!answer.ok) throw new Error(words('stopped'));
  };
  // The first one also loads the model, which later happens while the person is speaking.
  let timer = 0;
  const tooLong = new Promise<never>((_, no) => {
    timer = window.setTimeout(() => no(new Error('This phone is too slow for Voice sale.')), limit);
  });
  await Promise.race([read(), tooLong]).finally(() => window.clearTimeout(timer));
  if (!active()) throw new Error('Closed');
  const began = now();
  await read();
  const seconds = Math.max(1, Math.round((now() - began) / 1000));
  if (seconds > TOO_SLOW_SECONDS)
    throw new Error(
      `This phone is too slow for Voice sale: a short order would take about ${String(seconds)} seconds.`,
    );
  return { seconds };
}
