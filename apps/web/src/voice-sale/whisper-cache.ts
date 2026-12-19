import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import manifest from './whisper-files.json';

export const MODEL = manifest.revision;
export const MODEL_ROOT = '/whisper-model/';
const directory = () =>
  navigator.storage
    .getDirectory()
    .then((root) => root.getDirectoryHandle(`dawa-whisper-${MODEL}`, { create: true }));
const filename = (file: string) => file.replaceAll('/', '-');
const files = Object.entries(manifest.files);
export const MODEL_BYTES = files.reduce((sum, [, file]) => sum + file.bytes, 0);
const path = (file: string) => `${MODEL_ROOT}${MODEL}/${file}`;

async function cached(dir: FileSystemDirectoryHandle, name: string, bytes: number) {
  try {
    const file = await (await dir.getFileHandle(filename(name))).getFile();
    return file.size === bytes ? file : undefined;
  } catch {
    return undefined;
  }
}

export async function installed() {
  const dir = await directory();
  for (const [name, file] of files) if (!(await cached(dir, name, file.bytes))) return false;
  return true;
}

// The pinned ONNX export includes 24 optional encoder attention maps (3.46 GB)
// even with timestamps off. ORT still computes their terminal casts when only
// last_hidden_state is requested. Omit those Cast nodes and the attention output
// declarations from the in-memory GraphProto. Keep all weights and the original
// verified files intact. Byte 18 is the graph field tag, followed by its varint
// byte length. These ranges and lengths apply only to these exact SHA-256 pins.
function inferenceGraph(file: File, hash: string): Blob {
  if (hash === '23287cf9110d90cdf1f1e929389a7508cce73b3b628ca075309dac3a3193718a') {
    return new Blob([
      file.slice(0, 19),
      new Uint8Array([225, 184, 162, 165, 2]),
      file.slice(24, 430264),
      file.slice(432276, 614879882),
      file.slice(614881336),
    ]);
  }
  return file;
}

export async function localModelFile(url: string | URL) {
  const file = files.find(([name]) => path(name) === String(url));
  if (file) {
    const blob = await cached(await directory(), file[0], file[1].bytes);
    if (blob) {
      const body = inferenceGraph(blob, file[1].sha256);
      return new Response(body, { headers: { 'Content-Length': String(body.size) } });
    }
  }
  return new Response(null, { status: 404 });
}

// OPFS commits a file only after successful verification and close. Retain completed
// files across interrupted downloads, without buffering the whole model in memory.
export async function downloadModel(
  progress: (bytes: number) => void,
  signal: AbortSignal,
  repair = false,
) {
  const dir = await directory();
  let total = 0;
  for (const [file, expected] of files) {
    signal.throwIfAborted();
    const url = path(file);
    if (!repair && (await cached(dir, file, expected.bytes))) {
      total += expected.bytes;
      progress(total);
      continue;
    }
    const response = await fetch(url, {
      signal,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
    });
    if (!response.ok || !response.body) throw new Error('Model download failed');
    const hash = sha256.create();
    let size = 0;
    const stream = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.length;
          if (size > expected.bytes) throw new Error('Unexpected file size');
          hash.update(chunk);
          controller.enqueue(chunk);
          progress(total + size);
        },
        flush() {
          if (size !== expected.bytes || bytesToHex(hash.digest()) !== expected.sha256)
            throw new Error('Model verification failed');
        },
      }),
    );
    const handle = await dir.getFileHandle(filename(file), { create: true });
    await stream.pipeTo(await handle.createWritable(), { signal });
    total += size;
  }
}
