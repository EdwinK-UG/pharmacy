// Engineering load test. Only synthetic PCM is generated and consumed by the workflow.
// No scoring or references. Measure every native pass, trimming and catalogue matching.
import { readFileSync, existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('./voice-') && specifier.endsWith('.js') && context.parentURL) {
      const url = new URL(specifier, context.parentURL);
      if (!existsSync(fileURLToPath(url))) return next(specifier.slice(0, -3) + '.ts', context);
    }
    return next(specifier, context);
  },
});
const { recoverNative } = await import('../../web/src/pos/voice-engine.ts');
const catalogue = [
  ['Metformin', 'tablet strip', '500'],
  ['Aspirin', 'tablet strip', '75'],
  ['Aspirin', 'tablet strip', '300'],
  ['Cough syrup', 'bottle'],
  ['Paracetamol', 'bottle'],
  ['Paracetamol', 'tablet strip', '500'],
  ['Amoxicillin', 'capsule strip', '500'],
  ['Amoxicillin', 'bottle'],
  ['Ibuprofen', 'tablet strip', '400'],
  ['Hydrocortisone', 'tube'],
  ['Vitamin C', 'tablet strip'],
  ['Doxycycline', 'capsule strip', '100'],
  ['Omeprazole', 'capsule strip', '20'],
  ['Azithromycin', 'tablet strip', '500'],
  ['Ampicillin', 'capsule strip', '500'],
  ['Glucose', 'bottle'],
  ['Cetirizine', 'tablet strip', '10'],
  ['Ciprofloxacin', 'tablet strip', '500'],
  ['Diclofenac', 'tablet strip', '50'],
];
const products = new Map(
  catalogue.map(([brandName, units, strengthValue = ''], i) => [
    String(i),
    {
      id: String(i),
      brandName,
      genericName: '',
      synonyms: [],
      strengthValue,
      strengthUnit: strengthValue ? 'mg' : '',
      units: units.split(' ').map((name) => ({ name, level: name })),
    },
  ]),
);
// Stand in for browser codec decoding. Audio is already 16 kHz mono PCM.
globalThis.OfflineAudioContext = class {
  async decodeAudioData(bytes) {
    return { getChannelData: () => Float32Array.from(new Int16Array(bytes), (v) => v / 32768) };
  }
};
const post = globalThis.fetch;
let passes;
globalThis.fetch = async (url, options) => {
  if (!/^http:\/\/127\.0\.0\.1:18796\/orders(?:\/(?:plain|strength|hint))?$/.test(url))
    throw Error('Expected loopback only');
  const start = performance.now();
  const result = await post(url, {
    ...options,
    headers: { ...options.headers, Origin: 'http://tauri.localhost' },
  });
  passes.push(Math.round(performance.now() - start));
  return result;
};
const rows = [];
for (let i = 0; i < 12; i++) {
  const blob = new Blob([readFileSync((i % 6) + '.pcm')]);
  passes = [];
  const start = performance.now();
  const { lines, transcript } = await recoverNative(blob, products, () => true);
  const ms = Math.round(performance.now() - start);
  const digest = createHash('sha256')
    .update(JSON.stringify([transcript, lines]))
    .digest('hex')
    .slice(0, 16);
  // Separate differences in wording / confidence from changes to the top suggestion.
  const suggestions = lines.map((line) => [
    line.choices[0]?.id ?? null,
    line.qty,
    line.unit,
    line.strength,
    !!line.uncertain,
    !!line.ambiguous,
  ]);
  const picks = createHash('sha256').update(JSON.stringify(suggestions)).digest('hex').slice(0, 16);
  rows.push({ i, ms, passes, digest, picks });
  console.log(JSON.stringify(rows.at(-1)));
}
const mean = rows.reduce((a, r) => a + r.ms, 0) / rows.length;
console.log(
  JSON.stringify({
    mean,
    requests: rows.reduce((n, r) => n + r.passes.length, 0),
    cold: rows[0].ms,
    max: Math.max(...rows.map((r) => r.ms)),
  }),
);
