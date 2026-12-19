/**
 * Cloud speech for Voice sale (ADR-038 §2.3, Edwin 19 Dec 2026). Off unless the owner switches
 * it on for this computer. One recording is sent, only after the dispenser stops recording, to
 * this app's own server, which asks Cloudflare Workers AI to turn it into text. The till holds no
 * Cloudflare key: it signs each request with its licence device key, as cloud reading does.
 *
 * When the computer is offline, the day's allowance is used up or the call fails, the same
 * recording is heard on this computer instead (on-device Whisper when installed), with one line
 * saying so. Without on-device Whisper the recording is discarded and the panel falls back to the
 * browser's local speech, then typing.
 */
import { CLOUD_SPEECH_PATH, DEVICE_PROOF_PURPOSE, speechBinding } from '@dawa/cloud-reading';
import { createDeviceProof } from '@dawa/licensing';
import type { CloudIdentity } from '@dawa/reader-kit';
import type { OnDeviceWhisperEngine } from './speech.js';

const CHOICE_KEY = 'dawa.voiceSale.cloudSpeech';
const NOTICE_KEY = 'dawa.voiceSale.cloudSpeechNotice';
export const CLOUD_SPEECH_EVENT = 'dawa:voice-sale-cloud-speech';
/** How long one recording may take to come back before this computer hears it instead. */
export const CLOUD_SPEECH_TIMEOUT_MS = 20_000;

export const CLOUD_SPEECH_NOTICE =
  'Cloud speech sends each recording, with your stock names to help it spell them, to Cloudflare to be turned into text. DawaTill does not keep the recording or the text on its server. Say only medicines and quantities, never patient names or illnesses.';

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** True when the owner chose cloud speech on this computer. Off by default. */
export function cloudSpeechChosen(): boolean {
  return storage()?.getItem(CHOICE_KEY) === 'on';
}

export function setCloudSpeechChosen(on: boolean): void {
  const s = storage();
  if (!s) return;
  if (on) s.setItem(CHOICE_KEY, 'on');
  else s.removeItem(CHOICE_KEY);
  window.dispatchEvent(new Event(CLOUD_SPEECH_EVENT));
}

export function cloudSpeechNoticeSeen(): boolean {
  return storage()?.getItem(NOTICE_KEY) === '1';
}

export function markCloudSpeechNoticeSeen(): void {
  storage()?.setItem(NOTICE_KEY, '1');
}

/** 16-bit mono 16 kHz WAV from samples in [-1, 1]. */
export function encodeWav(pcm: Float32Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(44 + pcm.length * 2);
  const view = new DataView(out.buffer);
  const put = (at: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) out[at + i] = text.charCodeAt(i);
  };
  put(0, 'RIFF');
  view.setUint32(4, 36 + pcm.length * 2, true);
  put(8, 'WAVE');
  put(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  put(36, 'data');
  view.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i += 1) {
    const s = Math.max(-1, Math.min(1, pcm[i] ?? 0));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return out;
}

export class CloudSpeechError extends Error {
  constructor(
    readonly reason: 'offline' | 'allowance' | 'failed',
    message: string,
  ) {
    super(message);
  }
}

export interface CloudSpeechOptions {
  identity: CloudIdentity;
  fetch?: typeof fetch;
  now?: () => number;
  baseUrl?: string;
}

/** Sends one recording. Throws CloudSpeechError when it can't be heard in the cloud. */
export async function transcribeInCloud(
  pcm: Float32Array,
  prompt: string,
  signal: AbortSignal,
  opts: CloudSpeechOptions,
): Promise<string> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new CloudSpeechError('offline', 'No internet');
  }
  const audio = encodeWav(pcm);
  try {
    const proof = createDeviceProof({
      deviceId: opts.identity.deviceId,
      secretKeyHex: opts.identity.deviceSecretKeyHex,
      licenceId: opts.identity.licenceId,
      purpose: DEVICE_PROOF_PURPOSE,
      nowMs: (opts.now ?? Date.now)(),
      bind: await speechBinding(audio, prompt),
    });
    const form = new FormData();
    form.set('licence', opts.identity.licenceJson);
    form.set('prompt', prompt);
    form.set('audio', new Blob([audio], { type: 'audio/wav' }), 'speech.wav');
    const timeout = AbortSignal.timeout(CLOUD_SPEECH_TIMEOUT_MS);
    let res: Response;
    try {
      res = await (opts.fetch ?? fetch)(`${opts.baseUrl ?? ''}${CLOUD_SPEECH_PATH}`, {
        method: 'POST',
        body: form,
        headers: { 'x-dawa-device': proof },
        credentials: 'omit',
        signal: AbortSignal.any([signal, timeout]),
      });
    } catch {
      signal.throwIfAborted();
      throw new CloudSpeechError(
        navigator.onLine === false ? 'offline' : 'failed',
        'Cloud speech could not connect',
      );
    }
    const body = (await res.json().catch(() => null)) as {
      text?: unknown;
      error?: { code?: string };
    } | null;
    if (res.status === 429) throw new CloudSpeechError('allowance', 'Allowance used up');
    if (!res.ok || typeof body?.text !== 'string') {
      throw new CloudSpeechError('failed', 'Cloud speech failed');
    }
    return body.text;
  } finally {
    audio.fill(0);
  }
}

const FALLBACK_LINE: Record<CloudSpeechError['reason'], string> = {
  offline: 'No internet, so this computer heard the order.',
  allowance: "Today's cloud speech allowance is used up, so this computer heard the order.",
  failed: 'Cloud speech failed, so this computer heard the order.',
};

/**
 * Cloud first, then on-device Whisper on the same recording. Without a local engine a cloud
 * failure is passed on, and the panel falls back to browser speech or typing.
 */
export function cloudSpeechEngine(
  opts: CloudSpeechOptions,
  local: OnDeviceWhisperEngine | null,
  onFallback: (line: string) => void,
): OnDeviceWhisperEngine {
  return {
    async transcribe(pcm, prompt, signal) {
      try {
        return await transcribeInCloud(pcm, prompt, signal, opts);
      } catch (err) {
        signal.throwIfAborted();
        if (!local) throw err;
        onFallback(
          err instanceof CloudSpeechError ? FALLBACK_LINE[err.reason] : FALLBACK_LINE.failed,
        );
        return local.transcribe(pcm, prompt, signal);
      }
    },
  };
}
