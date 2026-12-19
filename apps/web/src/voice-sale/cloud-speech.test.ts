// @vitest-environment happy-dom
import { generateDeviceKeyPair } from '@dawa/licensing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CloudSpeechError,
  cloudSpeechChosen,
  cloudSpeechEngine,
  encodeWav,
  setCloudSpeechChosen,
  transcribeInCloud,
} from './cloud-speech.js';
import { chooseSpeechEngine } from './speech.js';

const device = generateDeviceKeyPair();
const identity = {
  licenceJson: '{"licence":true}',
  licenceId: 'lic_TEST',
  deviceId: 'dev-1',
  deviceSecretKeyHex: device.secretKeyHex,
};
const pcm = () => new Float32Array([0, 0.5, -0.5, 1]);
const reply = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }));

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe('cloud speech', () => {
  it('is off by default and the owner can switch it on for this computer', () => {
    expect(cloudSpeechChosen()).toBe(false);
    setCloudSpeechChosen(true);
    expect(cloudSpeechChosen()).toBe(true);
    setCloudSpeechChosen(false);
    expect(cloudSpeechChosen()).toBe(false);
  });

  it('encodes 16 kHz mono 16-bit WAV', () => {
    const wav = encodeWav(pcm());
    expect(String.fromCharCode(...wav.subarray(0, 4))).toBe('RIFF');
    expect(wav.length).toBe(44 + 8);
    expect(new DataView(wav.buffer).getUint32(24, true)).toBe(16_000);
  });

  it('sends one signed recording with the stock hint and no cookies', async () => {
    const fetch = reply(200, { text: 'Panadol two strips' });
    const text = await transcribeInCloud(pcm(), 'Panadol.', new AbortController().signal, {
      identity,
      fetch,
    });
    expect(text).toBe('Panadol two strips');
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/cloud-speech');
    expect(init.credentials).toBe('omit');
    expect((init.headers as Record<string, string>)['x-dawa-device']).toBeTruthy();
    const form = init.body as FormData;
    expect(form.get('prompt')).toBe('Panadol.');
    expect(form.get('licence')).toBe(identity.licenceJson);
    expect(form.get('audio')).toBeInstanceOf(Blob);
  });

  it('says why the cloud could not hear it', async () => {
    const signal = new AbortController().signal;
    await expect(
      transcribeInCloud(pcm(), '', signal, { identity, fetch: reply(429, {}) }),
    ).rejects.toMatchObject({ reason: 'allowance' });
    await expect(
      transcribeInCloud(pcm(), '', signal, { identity, fetch: reply(502, {}) }),
    ).rejects.toMatchObject({ reason: 'failed' });
    vi.stubGlobal('navigator', { onLine: false });
    const fetch = reply(200, { text: 'x' });
    await expect(transcribeInCloud(pcm(), '', signal, { identity, fetch })).rejects.toMatchObject({
      reason: 'offline',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('hears the same recording on this computer when the cloud fails, with one line', async () => {
    const local = { transcribe: vi.fn(async () => 'Panadol two strips') };
    const onFallback = vi.fn();
    const engine = cloudSpeechEngine({ identity, fetch: reply(429, {}) }, local, onFallback);
    const recording = pcm();
    expect(await engine.transcribe(recording, 'Panadol.', new AbortController().signal)).toBe(
      'Panadol two strips',
    );
    expect(local.transcribe).toHaveBeenCalledWith(recording, 'Panadol.', expect.anything());
    expect(onFallback).toHaveBeenCalledWith(
      "Today's cloud speech allowance is used up, so this computer heard the order.",
    );
    const alone = cloudSpeechEngine({ identity, fetch: reply(502, {}) }, null, onFallback);
    await expect(alone.transcribe(pcm(), '', new AbortController().signal)).rejects.toBeInstanceOf(
      CloudSpeechError,
    );
  });

  it('is chosen before local speech when switched on, and never again after a failure', async () => {
    const cloud = { options: { identity }, onFallback: vi.fn() };
    const chosen = await chooseSpeechEngine({}, 'available', { cloud });
    expect(chosen).toMatchObject({ source: 'on_device_whisper', cloud: { localFallback: false } });
    const after = await chooseSpeechEngine({}, 'available', { cloud, skipWhisper: true });
    expect(after.source).toBe('on_device');
  });
});
