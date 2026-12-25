import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isFile, LIBRARIES, MODEL, samples } from './android-voice.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('the phone gets the same speech model as the Windows app', () => {
  const windows = read('../../voice/install.mjs');
  assert.ok(windows.includes(MODEL.sha256));
  assert.ok(windows.includes(MODEL.file));
  assert.ok(read('../src-tauri/android/VoiceService.kt').includes('voice/' + MODEL.file));
});

test('a model of another size or content is not taken', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'dawa-voice-'));
  const path = join(folder, 'model.bin');
  const sha256 = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'; // "hello"
  try {
    assert.equal(await isFile(path, { size: 5, sha256 }), false);
    writeFileSync(path, 'hello');
    assert.equal(await isFile(path, { size: 5, sha256 }), true);
    assert.equal(await isFile(path, { size: 6, sha256 }), false);
    writeFileSync(path, 'jello');
    assert.equal(await isFile(path, { size: 5, sha256 }), false);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test('the app loads only libraries that are built for every kind of phone it runs on', () => {
  const service = read('../src-tauri/android/VoiceService.kt');
  const loaded = service.match(/"dawa_voice\w*"/g).map((name) => name.slice(1, -1));
  for (const libraries of Object.values(LIBRARIES))
    assert.deepEqual(Object.keys(libraries).sort(), [...new Set(loaded)].sort());
});

test('a recording is filled up with silence, and another kind is refused', () => {
  const wav = Buffer.alloc(48);
  wav.write('RIFF', 0, 'latin1');
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16_000, 24);
  wav.write('data', 36, 'latin1');
  wav.writeInt16LE(7, 44);
  wav.writeInt16LE(-7, 46);
  const sound = samples(wav, 4);
  assert.deepEqual(
    [0, 1, 2, 3].map((i) => sound.readInt16LE(i * 2)),
    [7, -7, 0, 0],
  );
  assert.equal(samples(wav, 1).length, 4);
  wav.writeUInt32LE(48_000, 24);
  assert.throws(() => samples(wav), /16 kHz/);
  assert.throws(() => samples(Buffer.alloc(48)), /Not a recording/);
});
