import assert from 'node:assert/strict';
import { test } from 'node:test';
import { editDistance, wavPcm, scoreLines } from './voice-eval/evaluate.mjs';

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

import { PharmacySearchIndex, indexSaleProduct } from '../packages/search/dist/index.js';

test('Sell and speech evaluation rank distinct sales independently of units sold', () => {
  const common = {
    brandName: 'Example',
    genericName: 'Example',
    totalSellableBase: 150,
    strengthValue: '20',
    strengthUnit: 'mg',
  };
  const stock = [
    { ...common, id: 'bulk', unitsSold90d: 100, salesCount90d: 1 },
    { ...common, id: 'frequent', unitsSold90d: 9, salesCount90d: 9 },
  ];
  const docs = stock.map((p) => indexSaleProduct(p, p.salesCount90d));
  assert.equal(docs[1].salesFreq, 8);
  assert.equal(docs[0].strength, '20mg');
  assert.equal(new PharmacySearchIndex(docs).search('Example', 2)[0].productId, 'frequent');
});

test('name matches do not conceal a wrong count, unit, or missed or forced choice', () => {
  const a = {
    productId: 'a',
    strength: '2mg',
    form: 'tablet',
    qty: 10,
    unitLevel: 'tablet',
    ready: true,
  };
  const result = scoreLines(
    [a, a, a],
    [
      { ...a, qty: 1, unitLevel: 'strip' },
      { ...a, ready: false },
      { ...a, productId: 'b' },
    ],
  );
  assert.deepEqual(result, {
    slots: 3,
    identity: 2,
    strength: 3,
    form: 3,
    quantity: 2,
    unit: 2,
    joint: 1,
    readyJoint: 0,
    omissions: 1,
    additions: 1,
  });
  assert.equal(scoreLines([a], [a, a]).slots, 2);
  assert.equal(scoreLines([a], [{}]).omissions, 1);
});
