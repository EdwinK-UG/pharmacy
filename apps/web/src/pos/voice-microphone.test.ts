import { afterEach, expect, it, vi } from 'vitest';
import { openMicrophone } from './voice-microphone.js';

afterEach(() => vi.unstubAllGlobals());
const refusing = (name: string) =>
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: () => Promise.reject(new DOMException('Requested device not found', name)),
    },
  });

it('says in plain words why there is no microphone', async () => {
  refusing('NotFoundError');
  await expect(openMicrophone()).rejects.toThrow('No microphone found. Connect one and try again.');
  refusing('NotAllowedError');
  await expect(openMicrophone()).rejects.toThrow('Microphone permission was refused.');
  refusing('NotReadableError');
  await expect(openMicrophone()).rejects.toThrow('The microphone could not be opened.');
  vi.stubGlobal('navigator', {});
  await expect(openMicrophone()).rejects.toThrow('cannot open a microphone here');
});

it('hands over the microphone when it opens', async () => {
  const stream = {};
  const getUserMedia = vi.fn(() => Promise.resolve(stream));
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  await expect(openMicrophone()).resolves.toBe(stream);
  expect(getUserMedia).toHaveBeenCalledWith({ audio: { channelCount: 1, noiseSuppression: true } });
});
