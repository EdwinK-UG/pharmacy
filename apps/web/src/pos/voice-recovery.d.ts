import type { matchList } from './voice-recovery-match.js';
export function recoverOrder(
  products: Parameters<typeof matchList>[0],
  pcm: Int16Array<ArrayBuffer>,
  decode: (audio: Int16Array<ArrayBuffer>, mode: number, prompt?: string) => Promise<string>,
): Promise<ReturnType<typeof matchList>>;
