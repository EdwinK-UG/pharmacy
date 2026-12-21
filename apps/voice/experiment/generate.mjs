import m from 'mespeak';
import fs from 'node:fs';
import config from 'mespeak/src/mespeak_config.json' with { type: 'json' };
import voice from 'mespeak/voices/en/en-us.json' with { type: 'json' };
m.loadConfig(config);
m.loadVoice(voice);
const scripts = [
  'Two tablets of metformin.',
  'Four strips of aspirin. One bottle of cough syrup.',
  'Amoxicillin five hundred milligrams, six capsules. Two tablets of aspirin.',
  'Five capsules of amoxicillin. Two bottles of paracetamol. Ten tablets of vitamin C. Four strips of ibuprofen.',
  'Two tubes of hydrocortisone. Three strips of metformin five hundred milligrams. One bottle of amoxicillin. Two tablets of aspirin. Six capsules of doxycycline.',
  'Ten tablets of aspirin. Paracetamol five hundred milligrams, two strips. I need six tablets of metformin. Three tubes of hydrocortisone. Two bottles of cough syrup. Amoxicillin, ten capsules.',
];
for (const [i, script] of scripts.entries()) {
  const wav = Buffer.from(m.speak(script, { rawdata: 'buffer', speed: 165 }));
  if (wav.readUInt32LE(24) !== 22050 || wav.readUInt16LE(34) !== 16)
    throw Error('Unexpected audio');
  const count = Math.floor((((wav.length - 44) / 2) * 16000) / 22050);
  const pcm = Buffer.alloc(2 * count);
  for (let j = 0; j < count; j++) {
    const x = (j * 22050) / 16000,
      k = Math.floor(x),
      t = x - k;
    pcm.writeInt16LE(
      Math.round((1 - t) * wav.readInt16LE(44 + 2 * k) + t * wav.readInt16LE(46 + 2 * k)),
      2 * j,
    );
  }
  fs.writeFileSync(i + '.pcm', pcm);
}
