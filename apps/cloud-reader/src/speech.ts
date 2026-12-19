/**
 * Cloud speech for Voice sale (ADR-038 §2.3, Edwin 19 Dec 2026): one recording, sent only after
 * the dispenser stops recording, is turned into text by Cloudflare Workers AI
 * (`@cf/openai/whisper-large-v3-turbo`) with the pharmacy's stock names as a hint.
 *
 * - Who may ask: a licensed, activated till, exactly as for cloud reading (licence and a device
 *   signature over this recording and hint, good once).
 * - Never kept: the audio and the text are not stored or logged here. Only per-pharmacy and
 *   overall counters of seconds per day are kept, to cap the cost.
 * - Off unless CLOUD_SPEECH is "on" where this runs (staging only for now).
 */
import {
  CLOUD_SPEECH_MAX_PROMPT,
  CLOUD_SPEECH_MAX_SECONDS,
  DEVICE_PROOF_PURPOSE,
  speechBinding,
} from '@dawa/cloud-reading';
import { authenticate, dayKey } from './entitlement.js';
import { readSettings, type Env as ReaderEnv, type KvLike } from './env.js';
import { kvUsageStore, memoryUsageStore, type UsageStore } from './usage.js';

export const SPEECH_MODEL = '@cf/openai/whisper-large-v3-turbo';

export interface AiLike {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

export interface SpeechEnv {
  AI?: AiLike;
  USAGE?: KvLike;
  CLOUD_SPEECH?: string;
  /** Audio minutes per pharmacy per day (UTC). Default 200. */
  SPEECH_DAILY_MINUTES?: string;
  /** Audio minutes for all pharmacies together per day (UTC). Default 2000. */
  SPEECH_GLOBAL_DAILY_MINUTES?: string;
  LICENCE_PUBLIC_KEYS?: string;
  /**
   * The same keys under another name, for a Pages project: its build refuses a preview that sets
   * LICENCE_PUBLIC_KEYS (scripts/build-env.mjs), and Functions see the build's variables.
   */
  SPEECH_LICENCE_PUBLIC_KEYS?: string;
  ALLOW_TEST_LICENCE?: string;
}

const DAY_TTL = 2 * 24 * 3600;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
const refuse = (status: number, code: string, message: string) =>
  json(status, { error: { code, message } });

function minutes(v: string | undefined, fallback: number): number {
  const n = v === undefined ? NaN : Number.parseInt(v, 10);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** Seconds of 16-bit mono 16 kHz WAV audio, or null when it isn't that. */
export function wavSeconds(bytes: Uint8Array): number | null {
  if (bytes.length < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE' || tag(12) !== 'fmt ' || tag(36) !== 'data')
    return null;
  const format = view.getUint16(20, true);
  const channels = view.getUint16(22, true);
  const rate = view.getUint32(24, true);
  const bits = view.getUint16(34, true);
  if (format !== 1 || channels !== 1 || rate !== 16_000 || bits !== 16) return null;
  return (bytes.length - 44) / (rate * 2);
}

function toBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(out);
}

export async function handleSpeech(
  request: Request,
  env: SpeechEnv,
  nowMs = Date.now(),
  usageOverride?: UsageStore,
): Promise<Response> {
  if (request.method !== 'POST') return refuse(405, 'invalid_request', 'Use POST');
  if (env.CLOUD_SPEECH?.trim().toLowerCase() !== 'on' || !env.AI) {
    return refuse(503, 'off', 'Cloud speech is not offered here');
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return refuse(400, 'invalid_request', 'Send the recording as a form');
  }
  const audioPart = form.get('audio');
  const prompt = String(form.get('prompt') ?? '').slice(0, CLOUD_SPEECH_MAX_PROMPT + 1);
  if (!(audioPart instanceof Blob) || prompt.length > CLOUD_SPEECH_MAX_PROMPT) {
    return refuse(400, 'invalid_request', 'Send one recording and a short hint');
  }
  const audio = new Uint8Array(await audioPart.arrayBuffer());
  const seconds = wavSeconds(audio);
  if (seconds === null || seconds <= 0 || seconds > CLOUD_SPEECH_MAX_SECONDS) {
    return refuse(400, 'invalid_request', 'Send up to 30 seconds of 16 kHz mono audio');
  }

  const settings = readSettings({
    LICENCE_PUBLIC_KEYS: env.SPEECH_LICENCE_PUBLIC_KEYS ?? env.LICENCE_PUBLIC_KEYS,
    ALLOW_TEST_LICENCE: env.ALLOW_TEST_LICENCE,
  } as unknown as ReaderEnv);
  const usage = usageOverride ?? (env.USAGE ? kvUsageStore(env.USAGE) : memoryUsageStore());
  const who = await authenticate({
    licenceJson: typeof form.get('licence') === 'string' ? String(form.get('licence')) : null,
    deviceProof: request.headers.get('x-dawa-device'),
    purpose: DEVICE_PROOF_PURPOSE,
    bind: await speechBinding(audio, prompt),
    nowMs,
    settings,
    usage,
    mismatchMessage: 'The device signature does not match the recording sent',
  });
  if (!who.ok) return refuse(who.status, who.code, who.message);

  // Count whole seconds before calling the model, so parallel calls can't all slip under the cap.
  const used = Math.ceil(seconds);
  const day = dayKey(nowMs);
  const mine = `speech:${who.licence.licenceId}:${day}`;
  const all = `speech:all:${day}`;
  const perPharmacy = minutes(env.SPEECH_DAILY_MINUTES, 200) * 60;
  const overall = minutes(env.SPEECH_GLOBAL_DAILY_MINUTES, 2000) * 60;
  const [mineNow, allNow] = [
    await usage.incr(mine, DAY_TTL, used),
    await usage.incr(all, DAY_TTL, used),
  ];
  const giveBack = async () => {
    await usage.decr(mine, DAY_TTL, used);
    await usage.decr(all, DAY_TTL, used);
  };
  if (mineNow > perPharmacy || allNow > overall) {
    await giveBack();
    return refuse(429, 'allowance_exhausted', "Today's cloud speech allowance is used up");
  }

  try {
    const result = (await env.AI.run(SPEECH_MODEL, {
      audio: toBase64(audio),
      task: 'transcribe',
      language: 'en',
      vad_filter: true,
      ...(prompt ? { initial_prompt: prompt } : {}),
    })) as { text?: unknown } | null;
    const text = typeof result?.text === 'string' ? result.text.trim() : '';
    return json(200, { text, seconds: used, usedToday: mineNow, capToday: perPharmacy });
  } catch {
    await giveBack();
    return refuse(502, 'provider_error', 'Cloud speech failed');
  } finally {
    audio.fill(0);
  }
}
