import { isAndroidShell } from '../android-shell.js';
import { asCountWords } from './voice-count-text.js';
import { phoneVoiceOn } from './phone-voice.js';
import { ask, nativeReady, speechWindow, withRoom } from './voice-engine.js';

/**
 * Counting by voice with the voice-order model, where its engine runs: the Windows app, a computer
 * with the helper, and the Android app with Voice sale on. It uses the engine's mode for a given
 * wording, so orders are read exactly as before. The words only show the shape of a stock line.
 */
const shape =
  'Stock count. Three boxes and ten loose tablets, batch P four eight, expiry December twenty twenty eight.';

/** What was said, or null where the engine is not there: the small counting model reads it then. */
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
      '/orders/hint',
      {
        headers: { 'Content-Type': 'application/octet-stream', 'X-Dawa-Hint': shape },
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
