import { afterEach, expect, it, vi } from 'vitest';
import { downloadModel, installed, localModelFile, MODEL_ROOT, MODEL } from './whisper-cache.js';

vi.mock('./whisper-files.json', () => ({
  default: {
    revision: 'fixture',
    files: {
      'config.json': {
        bytes: 3,
        sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      },
    },
  },
}));

afterEach(() => vi.unstubAllGlobals());

it('rejects corrupt downloads, verifies a retry, and uses only cached files for inference', async () => {
  let file: Blob | undefined;
  const getFileHandle = async () => ({
    getFile: async () => file,
    createWritable: async () => {
      const chunks: BlobPart[] = [];
      return new WritableStream<BlobPart>({
        write(chunk) {
          chunks.push(chunk);
        },
        close() {
          file = new Blob(chunks);
        },
      });
    },
  });
  vi.stubGlobal('navigator', {
    storage: {
      getDirectory: async () => ({ getDirectoryHandle: async () => ({ getFileHandle }) }),
    },
  });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response('bad'))
    .mockResolvedValueOnce(new Response('abc'));
  vi.stubGlobal('fetch', fetch);
  const progress = vi.fn();
  const signal = new AbortController().signal;
  await expect(downloadModel(progress, signal)).rejects.toThrow(/verification/);
  expect(await installed()).toBe(false);
  await downloadModel(progress, signal);
  expect(progress).toHaveBeenLastCalledWith(3);
  expect(await installed()).toBe(true);
  await downloadModel(progress, signal);
  const url = MODEL_ROOT + MODEL + '/config.json';
  expect(await (await localModelFile(url)).text()).toBe('abc');
  expect((await localModelFile(url + '?x')).status).toBe(404);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledWith(
    url,
    expect.objectContaining({ credentials: 'omit', redirect: 'error' }),
  );
});
