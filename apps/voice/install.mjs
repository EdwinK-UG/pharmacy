import { pack } from './pack.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  copyFileSync,
  mkdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('.', import.meta.url));
const mac = process.platform === 'darwin';
const dest = mac
  ? join(homedir(), 'Library/Application Support/DawaTill Voice')
  : join(root, '../desktop/src-tauri/voice');
const build = join(root, 'build', 'optimized-small');
const model = 'ggml-small.en-q5_0.bin';
const hash = '785eb47dbbcdbaaeb7ccf4921477ca3b7efc509792ec50ee68e73b5a8af8dc70';
const valid = (p) =>
  existsSync(p) && createHash('sha256').update(readFileSync(p)).digest('hex') === hash;
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' });
mkdirSync(dest, { recursive: true });
const path = join(mac ? dest : build, model);
const checkout = join(homedir(), 'dawatill-speech-test/whisper.cpp');
const localSource =
  mac &&
  existsSync(checkout) &&
  execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() ===
    '96ec4d9823e9d0211944172da35f9f29134af990';
run('cmake', [
  '-S',
  root,
  '-B',
  build,
  '-DCMAKE_BUILD_TYPE=Release',
  ...(localSource ? ['-DWHISPER_REPO=' + checkout] : []),
]);
run('cmake', [
  '--build',
  build,
  '--target',
  'dawa-voice',
  '--config',
  'Release',
  '--parallel',
  '3',
]);
if (!valid(path)) {
  const local = join(homedir(), 'dawatill-speech-test/models', model);
  if (valid(local)) copyFileSync(local, path + '.part');
  else {
    const full = join(build, 'ggml-small.en.bin');
    run('curl', [
      '-fL',
      '--retry',
      '3',
      'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.en.bin',
      '-o',
      full,
    ]);
    if (
      createHash('sha256').update(readFileSync(full)).digest('hex') !==
      'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d'
    )
      throw Error('Whisper source model verification failed');
    run('cmake', [
      '--build',
      build,
      '--config',
      'Release',
      '--target',
      'whisper-quantize',
      '--parallel',
      '3',
    ]);
    run(join(build, 'tools', mac ? 'whisper-quantize' : 'whisper-quantize.exe'), [
      full,
      path + '.part',
      'q5_0',
    ]);
  }
  if (!valid(path + '.part')) throw Error('Whisper Q5 model verification failed');
  renameSync(path + '.part', path);
}
if (!mac) pack(path, dest);
run('cmake', ['--install', build, '--config', 'Release', '--prefix', dest, '--component', 'Voice']);
if (process.platform === 'win32') {
  // The build machine has the Visual C++ runtime. A pharmacy's computer may not, and then the helper
  // would not start there and nothing would say so.
  const needs = readFileSync(join(dest, 'dawa-voice.exe'), 'latin1').match(
    /\b(?:msvcp|vcruntime|concrt|vcomp)\d+\w*\.dll/gi,
  );
  if (needs) throw Error('The voice helper needs ' + [...new Set(needs)].join(', '));
  execFileSync(join(dest, 'dawa-voice.exe'), ['--check-model'], { cwd: dest, stdio: 'inherit' });
}
if (mac) {
  run(join(dest, 'dawa-voice'), ['--check-model', path]);
  const label = 'app.dawatill.voice';
  const agents = join(homedir(), 'Library/LaunchAgents');
  mkdirSync(agents, { recursive: true });
  const plist = join(agents, label + '.plist');
  const xml = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  writeFileSync(
    plist,
    '<plist version="1.0"><dict><key>Label</key><string>' +
      label +
      '</string><key>ProgramArguments</key><array><string>' +
      xml(join(dest, 'dawa-voice')) +
      '</string><string>' +
      xml(path) +
      '</string></array><key>RunAtLoad</key><true/></dict></plist>',
  );
  const domain = 'gui/' + String(process.getuid());
  try {
    execFileSync('launchctl', ['bootout', domain + '/' + label], { stdio: 'ignore' });
  } catch {
    // First installation has no previous job.
  }
  // The previous helper can take a few seconds to stop. Until then macOS refuses to start it again.
  for (let left = 20; ; left--) {
    try {
      execFileSync('launchctl', ['bootstrap', domain, plist], {
        stdio: left ? 'ignore' : 'inherit',
      });
      break;
    } catch (error) {
      if (!left) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }
}
