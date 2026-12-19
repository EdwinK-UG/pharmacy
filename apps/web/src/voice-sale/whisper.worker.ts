import {
  env,
  LogLevel,
  Tensor,
  WhisperFeatureExtractor,
  WhisperForConditionalGeneration,
  WhisperTokenizer,
} from '@huggingface/transformers';
import { MODEL, localModelFile, MODEL_ROOT } from './whisper-cache.js';

async function loadWhisper() {
  // The owner downloads the pinned model separately. Even optional files are cache-only.
  env.logLevel = LogLevel.NONE;
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.useBrowserCache = false;
  env.localModelPath = MODEL_ROOT;
  env.fetch = localModelFile;
  env.useWasmCache = false;
  const wasm = env.backends.onnx.wasm;
  if (!wasm) throw new Error('WebGPU runtime unavailable');
  wasm.numThreads = 1;
  const runtime = new URL(__WHISPER_RUNTIME__, self.location.origin).href;
  wasm.wasmPaths = { mjs: runtime + '.mjs', wasm: runtime + '.wasm' };

  const tokenizer = await WhisperTokenizer.from_pretrained(MODEL);
  const extractor = await WhisperFeatureExtractor.from_pretrained(MODEL);
  const model = await WhisperForConditionalGeneration.from_pretrained(MODEL, {
    device: 'webgpu',
    session_options: {
      enableCpuMemArena: false,
      enableMemPattern: false,
      extra: { session: { disable_prepacking: '1' } },
    },
    dtype: { encoder_model: 'fp16', decoder_model_merged: 'q4f16' },
  });

  // The stock-name hints are the same for every recording until stock changes: tokenize once.
  let lastPrompt: string | undefined;
  let lastHints: number[] = [];
  const hintTokens = (prompt: string) => {
    if (prompt !== lastPrompt) {
      lastPrompt = prompt;
      lastHints = prompt
        ? tokenizer.encode(' ' + prompt, { add_special_tokens: false }).slice(-200)
        : [];
    }
    return lastHints;
  };

  const run = async (pcm: Float32Array, prompt: string, maxNewTokens: number) => {
    // medium.en's <|startofprev|> prompt precedes <|startoftranscript|><|notimestamps|>.
    // Retain the end of buildSpeechHints (reserved spellings) and decode only new tokens.
    const hints = hintTokens(prompt);
    const prefix = [...(hints.length ? [50360, ...hints] : []), 50257, 50362];
    const { input_features } = await extractor(pcm);
    const output = await model.generate({
      inputs: input_features,
      decoder_input_ids: prefix,
      max_new_tokens: maxNewTokens,
      do_sample: false,
      return_timestamps: false,
    });
    if (!(output instanceof Tensor)) throw new Error('Unexpected Whisper output');
    return tokenizer
      .decode(Array.from(output.data as BigInt64Array, Number).slice(prefix.length), {
        skip_special_tokens: true,
      })
      .trim();
  };

  // Warm-up: WebGPU compiles its shaders on the first run of each model. Run one second of
  // silence through the encoder and one decoder step now, while the panel still shows
  // "Checking Whisper on this device…", so the first real recording isn't the slow one.
  await run(new Float32Array(16_000), '', 1);

  return (pcm: Float32Array, prompt: string) => run(pcm, prompt, 224);
}

let transcribe: Awaited<ReturnType<typeof loadWhisper>>;
self.onmessage = async ({ data }: MessageEvent<{ pcm: Float32Array; prompt: string } | null>) => {
  try {
    if (!data) {
      transcribe = await loadWhisper();
      self.postMessage({ ok: true });
    } else {
      const text = await transcribe(data.pcm, data.prompt);
      self.postMessage({ ok: true, text });
    }
  } catch {
    self.postMessage({ ok: false });
  } finally {
    data?.pcm.fill(0);
  }
};
