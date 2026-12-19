import { createDeviceProof } from '@dawa/licensing';
import { DEVICE_PROOF_PURPOSE, speechBinding } from '@dawa/cloud-reading';
import { describe, expect, it, vi } from 'vitest';
import { handleSpeech, SPEECH_MODEL, wavSeconds, type SpeechEnv } from './speech.js';
import { device, NOW, signed, vendor } from './test-helpers.js';
import { memoryUsageStore } from './usage.js';

function wav(seconds: number): Uint8Array<ArrayBuffer> {
  const samples = Math.round(seconds * 16_000);
  const out = new Uint8Array(44 + samples * 2);
  const view = new DataView(out.buffer);
  const put = (at: number, s: string) => [...s].forEach((c, i) => (out[at + i] = c.charCodeAt(0)));
  put(0, 'RIFF');
  view.setUint32(4, 36 + samples * 2, true);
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
  view.setUint32(40, samples * 2, true);
  return out;
}

async function call(
  env: SpeechEnv,
  opts: {
    seconds?: number;
    prompt?: string;
    tamper?: boolean;
    usage?: ReturnType<typeof memoryUsageStore>;
  } = {},
) {
  const audio = wav(opts.seconds ?? 5);
  const prompt = opts.prompt ?? 'Panadol, Coartem.';
  const proof = createDeviceProof({
    deviceId: 'dev-1',
    secretKeyHex: device.secretKeyHex,
    licenceId: 'lic_PILOTONE0001',
    purpose: DEVICE_PROOF_PURPOSE,
    nowMs: NOW,
    bind: await speechBinding(audio, opts.tamper ? prompt + '!' : prompt),
  });
  const form = new FormData();
  form.set('licence', signed());
  form.set('prompt', prompt);
  form.set('audio', new Blob([audio], { type: 'audio/wav' }), 'speech.wav');
  const req = new Request('https://staging.example/cloud-speech', {
    method: 'POST',
    body: form,
    headers: { 'x-dawa-device': proof },
  });
  return handleSpeech(req, env, NOW, opts.usage ?? memoryUsageStore());
}

const ai = () => ({ run: vi.fn(async () => ({ text: ' Panadol two strips ' })) });
const env = (over: Partial<SpeechEnv> = {}): SpeechEnv => ({
  AI: ai(),
  CLOUD_SPEECH: 'on',
  LICENCE_PUBLIC_KEYS: vendor.publicKeyHex,
  ...over,
});

describe('cloud speech', () => {
  it('reads 16 kHz mono WAV length only', () => {
    expect(wavSeconds(wav(2))).toBe(2);
    expect(wavSeconds(new Uint8Array(10))).toBeNull();
  });

  it('transcribes a signed recording with the stock hint and English', async () => {
    const e = env();
    const res = await call(e);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ text: 'Panadol two strips', seconds: 5 });
    expect(e.AI?.run).toHaveBeenCalledWith(
      SPEECH_MODEL,
      expect.objectContaining({ language: 'en', initial_prompt: 'Panadol, Coartem.' }),
    );
  });

  it('is off unless switched on, and refuses unsigned or altered requests', async () => {
    expect((await call(env({ CLOUD_SPEECH: undefined }))).status).toBe(503);
    expect((await call(env(), { tamper: true })).status).toBe(401);
    expect((await call(env({ LICENCE_PUBLIC_KEYS: '' }))).status).toBe(401);
    const pages = env({
      LICENCE_PUBLIC_KEYS: undefined,
      SPEECH_LICENCE_PUBLIC_KEYS: vendor.publicKeyHex,
    });
    expect((await call(pages)).status).toBe(200);
  });

  it('caps audio minutes per pharmacy per day and hands back failed calls', async () => {
    const usage = memoryUsageStore();
    const e = env({ SPEECH_DAILY_MINUTES: '1' });
    expect((await call(e, { seconds: 30, usage })).status).toBe(200);
    expect((await call(e, { seconds: 30, usage })).status).toBe(200);
    const over = await call(e, { seconds: 5, usage });
    expect(over.status).toBe(429);
    const failing = env({
      AI: { run: vi.fn(async () => Promise.reject(new Error('down'))) },
      SPEECH_DAILY_MINUTES: '1',
    });
    const fresh = memoryUsageStore();
    expect((await call(failing, { seconds: 30, usage: fresh })).status).toBe(502);
    expect(fresh.dump()).toMatchObject({ 'speech:all:20261204': 0 });
  });

  it('refuses long recordings and long hints', async () => {
    expect((await call(env(), { seconds: 40 })).status).toBe(400);
    expect((await call(env(), { prompt: 'x'.repeat(901) })).status).toBe(400);
  });
});
