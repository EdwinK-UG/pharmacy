import type { matchList } from './voice-recovery-match.js';
export function recoverOrder(
  products: Parameters<typeof matchList>[0],
  pcm: Int16Array,
  decode: (audio: Int16Array, mode: number, prompt?: string) => Promise<string>,
): Promise<ReturnType<typeof matchList>>;
