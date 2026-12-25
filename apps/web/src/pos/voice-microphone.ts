import { microphoneError } from '../ui/microphone-error.js';

/** Opens the microphone. If it cannot, the error says what to do about it, in plain words. */
export async function openMicrophone(): Promise<MediaStream> {
  // The page has no such thing at all when its address is not a secure one.
  const devices = navigator.mediaDevices as MediaDevices | undefined;
  if (!devices) throw new Error('This device or browser cannot open a microphone here.');
  try {
    return await devices.getUserMedia({ audio: { channelCount: 1, noiseSuppression: true } });
  } catch (e) {
    throw microphoneError(e);
  }
}
