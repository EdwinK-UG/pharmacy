// Puts Voice sale's engine and speech model into the generated Android project (run after
// android-manifest.mjs, in CI):
//
//   node apps/desktop/scripts/android-voice.mjs arm64-v8a      for phones
//   node apps/desktop/scripts/android-voice.mjs x86_64         for the emulator
//
// On a computer with a phone's kind of processor (64-bit ARM), this builds the engine with the phone's
// settings and sends it a recording (16 kHz, mono, 16-bit):
//
//   node apps/desktop/scripts/android-voice.mjs check order.wav "Cedar Test" ", two tablets."
//
// 32-bit phones get no engine: the app tells them so (VoiceLine.kt). The model is the one the
// Windows app uses. It is made from the published one, checked by its hash every time, and never
// committed (apps/voice/README.md).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { arch, cpus } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MODEL = {
  file: 'ggml-small.en-q5_0.bin',
  size: 175222905,
  sha256: '785eb47dbbcdbaaeb7ccf4921477ca3b7efc509792ec50ee68e73b5a8af8dc70',
};
const SOURCE = {
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.en.bin',
  sha256: 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d',
};

/**
 * Two libraries for each processor: one that runs on every phone of that kind, and a quicker one
 * for those with the newer instructions. VoiceService.kt picks (`fast`).
 */
export const LIBRARIES = {
  'arm64-v8a': {
    dawa_voice: [],
    dawa_voice_fast: ['-DGGML_CPU_ARM_ARCH=armv8.2-a+dotprod+fp16'],
  },
  x86_64: {
    dawa_voice: ['AVX', 'AVX2', 'BMI2', 'FMA', 'F16C'].map((name) => `-DGGML_${name}=OFF`),
    dawa_voice_fast: [],
  },
};

export async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/** The file is there, whole and the right one. */
export async function isFile(path, { size, sha256: wanted }) {
  if (!existsSync(path) || (size !== undefined && statSync(path).size !== size)) return false;
  return (await sha256(path)) === wanted;
}

const run = (command, args) => execFileSync(command, args, { stdio: 'inherit' });
const jobs = String(Math.max(2, cpus().length));

function build(source, folder, target, options) {
  run('cmake', ['-S', source, '-B', folder, '-DCMAKE_BUILD_TYPE=Release', ...options]);
  run('cmake', ['--build', folder, '--target', target, '--parallel', jobs]);
}

const here = dirname(fileURLToPath(import.meta.url));
const voice = resolve(here, '../../voice');
const work = join(voice, 'build');

/** The speech model, made and checked if it is not here yet. */
async function speechModel() {
  const model = join(work, 'model', MODEL.file);
  if (!(await isFile(model, MODEL))) {
    mkdirSync(dirname(model), { recursive: true });
    const full = join(work, 'ggml-small.en.bin');
    run('curl', ['-fL', '--retry', '3', '--no-progress-meter', SOURCE.url, '-o', full]);
    if (!(await isFile(full, SOURCE))) throw new Error('The published model is not the known one');
    const host = join(work, 'host');
    build(voice, host, 'whisper-quantize', []);
    run(join(host, 'tools', 'whisper-quantize'), [full, `${model}.part`, 'q5_0']);
    rmSync(full);
    if (!(await isFile(`${model}.part`, MODEL))) throw new Error('The model came out different');
    renameSync(`${model}.part`, model);
  }
  return model;
}

/** The samples of a recording, filled up with silence to the length the app uses for a short order. */
export function samples(wav, length = 139_520) {
  const start = wav.indexOf('data') + 8;
  if (wav.toString('latin1', 0, 4) !== 'RIFF' || start < 44) throw new Error('Not a recording');
  if (wav.readUInt16LE(22) !== 1 || wav.readUInt32LE(24) !== 16_000)
    throw new Error('The recording must be mono, 16 kHz');
  const sound = wav.subarray(start);
  const filled = Buffer.alloc(Math.max(length * 2, sound.length));
  sound.copy(filled);
  return filled;
}

/** Both libraries of a phone's processor, run for real. The emulator can only translate them. */
async function check(wav, name, after) {
  if (arch() !== 'arm64') throw new Error('This needs a computer with a 64-bit ARM processor');
  const model = await speechModel();
  const sound = join(work, 'order.pcm');
  writeFileSync(sound, samples(readFileSync(wav)));
  const others = ['Paracetamol', 'Amoxicillin', 'Cetirizine', 'Metformin'];
  for (const [library, options] of Object.entries(LIBRARIES['arm64-v8a'])) {
    const folder = join(work, `check-${library}`);
    build(join(voice, 'android'), folder, 'phone', options);
    const ask = (...args) =>
      execFileSync(join(folder, 'voice-check'), [model, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'inherit'],
        timeout: 180_000,
      }).trim();
    console.log(`${library}, the numbers of the model: ${ask('numbers')}`);
    // As in the file, and with more room in memory (android/wide.h). The phone's memory decides.
    for (const room of ['narrow', 'wide']) {
      const said = ask(room, sound, after, name, ...others);
      console.log(`${library} ${room}: ${said}`);
      const { best, text } = JSON.parse(said);
      if (best !== name) throw new Error(`${library} found ${best} in stock, not ${name}`);
      if (!/\b(two|2)\b/i.test(text)) throw new Error(`${library} did not hear the quantity`);
    }
  }
}

async function main(abi) {
  const libraries = LIBRARIES[abi];
  if (!libraries) throw new Error(`No voice engine for ${abi}`);
  const ndk = process.env.NDK_HOME ?? process.env.ANDROID_NDK_LATEST_HOME;
  if (!ndk) throw new Error('Set NDK_HOME');
  const app = resolve(here, '../src-tauri/gen/android/app/src/main');
  if (!existsSync(app)) throw new Error('Generate the Android project first');

  for (const [name, options] of Object.entries(libraries)) {
    const folder = join(work, `${abi}-${name}`);
    build(join(voice, 'android'), folder, 'phone', [
      `-DCMAKE_TOOLCHAIN_FILE=${join(ndk, 'build/cmake/android.toolchain.cmake')}`,
      `-DANDROID_ABI=${abi}`,
      '-DANDROID_PLATFORM=android-24',
      '-DANDROID_STL=c++_static',
      `-DVOICE_LIBRARY=${name}`,
      ...options,
    ]);
    mkdirSync(join(app, 'jniLibs', abi), { recursive: true });
    copyFileSync(join(folder, `lib${name}.so`), join(app, 'jniLibs', abi, `lib${name}.so`));
  }

  const model = await speechModel();
  mkdirSync(join(app, 'assets/voice'), { recursive: true });
  copyFileSync(model, join(app, 'assets/voice', MODEL.file));
  // The licences ask for their notice in every copy.
  copyFileSync(join(voice, 'android/NOTICE.txt'), join(app, 'assets/voice/NOTICE.txt'));
  console.log(`Voice sale's engine and model are in the Android project (${abi})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'check') await check(...process.argv.slice(3));
  else await main(process.argv[2]);
}
