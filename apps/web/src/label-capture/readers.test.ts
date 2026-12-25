import { afterEach, expect, it, vi } from 'vitest';
import { record } from './readers.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  ['NotFoundError', 'No microphone found. Connect one and try again.'],
  ['NotAllowedError', 'Microphone permission was refused. Allow the microphone and try again.'],
])('says what to do when a count cannot open the microphone: %s', async (name, message) => {
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal(
    'AudioContext',
    class {
      resume = () => Promise.resolve();
      close = () => Promise.resolve();
    },
  );
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: () => Promise.reject(new DOMException('Requested device not found', name)),
    },
  });
  await expect(record(new AbortController().signal, () => undefined)).rejects.toThrow(message);
});
