/** Why the microphone did not open, in plain words that say what to do about it. */
export function microphoneError(e: unknown): Error {
  const name = e instanceof DOMException ? e.name : '';
  return new Error(
    name === 'NotFoundError'
      ? 'No microphone found. Connect one and try again.'
      : name === 'NotAllowedError'
        ? 'Microphone permission was refused. Allow the microphone and try again.'
        : 'The microphone could not be opened. Close other apps that use it and try again.',
    { cause: e },
  );
}
