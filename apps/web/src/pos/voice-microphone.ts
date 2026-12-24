/** Opens the microphone. If it cannot, the error says what to do about it, in plain words. */
export async function openMicrophone(): Promise<MediaStream> {
  // The page has no such thing at all when its address is not a secure one.
  const devices = navigator.mediaDevices as MediaDevices | undefined;
  if (!devices) throw new Error('This device or browser cannot open a microphone here.');
  try {
    return await devices.getUserMedia({ audio: { channelCount: 1, noiseSuppression: true } });
  } catch (e) {
    const name = e instanceof DOMException ? e.name : '';
    throw new Error(
      name === 'NotFoundError'
        ? 'No microphone found. Connect one and try again.'
        : name === 'NotAllowedError'
          ? 'Microphone permission was refused. Allow the microphone and try again.'
          : 'The microphone could not be opened. Close other apps that use it and try again.',
      { cause: e },
    );
  }
}
