import { it, expect } from 'vitest';
import { speechWindow, audioFrames } from './voice-engine.js';
it('trims quiet edges and retains both orders and the pause between them', () => {
  const pcm = new Float32Array(160000);
  pcm.fill(0.02, 32000, 40000);
  pcm.fill(0.04, 112000, 128000);
  const speech = speechWindow(pcm);
  expect(speech.length).toBe(107200);
  expect(speech[5600]).toBeCloseTo(0.02);
  expect(speech[speech.length - 5601]).toBeCloseTo(0.04);
  expect(audioFrames(27000)).toBe(160);
  expect(audioFrames(16000 * 60)).toBe(1500);
});
