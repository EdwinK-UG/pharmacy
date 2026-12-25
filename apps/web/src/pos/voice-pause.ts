import { stillLevel } from './voice-reread.js';
const every = 50;
/** Silence after which the list so far is worth reading. Pauses between words are shorter. */
const still = 400;
/** Less sound than this since the last pause is a cough or a click, not another order. */
const spoken = 250;
/**
 * Calls back when the speaker falls silent after saying something. It only listens to how loud
 * the microphone is. Without sound measurements it never calls, and orders are read after Stop.
 */
export function onPauses(stream: MediaStream, paused: () => void): () => void {
  let context: AudioContext | undefined;
  try {
    context = new AudioContext();
    const meter = context.createAnalyser();
    meter.fftSize = 2048;
    context.createMediaStreamSource(stream).connect(meter);
    const wave = new Float32Array(meter.fftSize),
      level: number[] = [];
    let sound = 0,
      silence = 0;
    const timer = setInterval(() => {
      meter.getFloatTimeDomainData(wave);
      const now = Math.sqrt(wave.reduce((sum, v) => sum + v * v, 0) / wave.length);
      level.push(now);
      if (now >= Math.max(0.002, stillLevel(level))) {
        sound += every;
        silence = 0;
        return;
      }
      silence += every;
      if (silence < still || sound < spoken) return;
      sound = 0;
      paused();
    }, every);
    return () => {
      clearInterval(timer);
      void context?.close().catch(() => undefined);
    };
  } catch {
    void context?.close().catch(() => undefined);
    return () => undefined;
  }
}
