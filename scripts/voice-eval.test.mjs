import assert from 'node:assert/strict';
import { test } from 'node:test';
import { editDistance, wavPcm } from './voice-eval/evaluate.mjs';

test('voice eval scores substitutions, missed names and extra names in spoken order', () => {
  assert.equal(editDistance(['panadol', 'cetirizine'], ['panadol', 'sertraline', 'amoxil']), 2);
  assert.equal(
    editDistance(['panadol', 'cetirizine'], [['paracetamol', 'panadol']], (word, names) =>
      names.includes(word),
    ),
    1,
  );
});

test('voice eval accepts 16 kHz mono PCM and rejects wrong rates and truncated data', () => {
  const wav = Buffer.alloc(46);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(2, 40);
  wav.writeInt16LE(-16384, 44);
  assert.equal(wavPcm(wav).readFloatLE(), -0.5);
  assert.throws(() => wavPcm(wav.subarray(0, 45)), /truncated/);
  wav.writeUInt32LE(44100, 24);
  assert.throws(() => wavPcm(wav), /mono 16 kHz/);
});
