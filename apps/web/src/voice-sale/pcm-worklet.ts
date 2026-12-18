declare const sampleRate: number;
declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

const TARGET_RATE = 16_000;
const CLIP_SAMPLES = TARGET_RATE * 30;
const CHUNK_SIZE = 320;

class VoicePcmProcessor extends AudioWorkletProcessor {
  private samples = new Float32Array(CHUNK_SIZE);
  private used = 0;
  private totalSamples = 0;
  private weight = 0;
  private sum = 0;
  private finished = false;

  constructor() {
    super();
    this.port.onmessage = ({ data }: MessageEvent<'finish' | 'clear'>) => {
      if (data === 'finish') this.finish();
      else {
        this.finished = true;
        this.samples.fill(0);
        this.sum = 0;
        this.weight = 0;
      }
    };
  }

  private flush() {
    if (!this.used) return;
    const pcm = this.samples;
    this.port.postMessage({ pcm, used: this.used }, [pcm.buffer]);
    this.samples = new Float32Array(CHUNK_SIZE);
    this.used = 0;
  }

  private finish() {
    if (this.finished) return;
    this.flush();
    this.finished = true;
    this.sum = 0;
    this.weight = 0;
    this.port.postMessage({ done: true });
  }

  process([channels]: Float32Array[][]): boolean {
    if (this.finished || !channels?.length) return !this.finished;
    const frameCount = channels[0]?.length ?? 0;
    for (let i = 0; i < frameCount; i += 1) {
      let mono = 0;
      for (const channel of channels) mono += (channel[i] ?? 0) / channels.length;
      // Weighted averaging over each output frame preserves timing across worklet blocks and
      // attenuates the high frequencies removed by downsampling.
      let remaining = TARGET_RATE / sampleRate;
      while (remaining > 1e-10) {
        const take = Math.min(remaining, 1 - this.weight);
        this.sum += take * mono;
        this.weight += take;
        remaining -= take;
        if (this.weight < 1 - 1e-10) break;
        this.samples[this.used++] = Math.max(-1, Math.min(1, this.sum));
        this.sum = 0;
        this.weight = 0;
        this.totalSamples += 1;
        if (this.used === CHUNK_SIZE) this.flush();
        if (this.totalSamples === CLIP_SAMPLES) {
          this.finish();
          return false;
        }
      }
    }
    return true;
  }
}

registerProcessor('voice-sale-pcm', VoicePcmProcessor);
export {};
