import { isAndroidShell } from '../android-shell.js';
import { asCountWords } from './voice-count-text.js';
import { phoneVoiceOn } from './phone-voice.js';
import { ask, nativeReady, speechWindow, withRoom } from './voice-engine.js';

/**
 * Keep the stock example on the screen only. The plain route sets an empty
 * recognition prompt on Windows and Android. Only the audio supplies field
 * values, including when a counter stops before saying the batch or expiry.
 * The caller matches the resulting text against the local catalogue.
 */
export async function readCount(
  pcm: Float32Array,
  signal: AbortSignal,
): Promise<{ heard: string; words: string } | null> {
  if ((isAndroidShell() && !phoneVoiceOn()) || !(await nativeReady())) return null;
  signal.throwIfAborted();
  const said = speechWindow(pcm);
  if (said.length < 4800 || !said.some((v) => Math.abs(v) > 0.01))
    throw new Error('No clear speech. Try again.');
  const samples = withRoom(
    Int16Array.from(said, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767)))),
  );
  try {
    const answer = await ask(
      '/orders/plain',
      {
        headers: { 'Content-Type': 'application/octet-stream' },
        body: samples,
      },
      () => !signal.aborted,
    );
    signal.throwIfAborted();
    if (!answer.ok) return null;
    const { text } = (await answer.json()) as { text?: unknown };
    const heard = typeof text === 'string' ? text.trim() : '';
    return heard ? { heard, words: asCountWords(heard) } : null;
  } catch (e) {
    if (signal.aborted) throw e;
    return null;
  } finally {
    samples.fill(0);
  }
}
