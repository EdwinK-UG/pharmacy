// Lossless Q5_0 expansion for the pinned Small English model. Generated at build time.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export function pack(path, dest, { compact = false, baseStudy = false } = {}) {
  if (baseStudy && !compact) throw Error('Base study supports only compact blocks');
  const source = readFileSync(path);
  const hash = (b) => createHash('sha256').update(b).digest('hex');
  const expectedSource = baseStudy
    ? 'ab8c5e525f2f38ca53ab6d7410cd805880e3598a9e9e6814bf81ad5469ec95fe'
    : '785eb47dbbcdbaaeb7ccf4921477ca3b7efc509792ec50ee68e73b5a8af8dc70';
  if (hash(source) !== expectedSource) throw Error('Unexpected Q5 source');
  let pos = 48;
  function int() {
    const n = source.readInt32LE(pos);
    pos += 4;
    return n;
  }
  const mel = int() * int() * 4;
  pos += mel;
  for (let n = int(); n > 0; n--) {
    const bytes = int();
    pos += bytes;
  }
  const meta = [Buffer.from(source.subarray(0, pos))],
    weights = [];
  if (!compact) meta[0].writeInt32LE(2007, 44);
  while (pos < source.length) {
    const start = pos,
      n = int(),
      nameBytes = int(),
      type = int();
    let count = 1;
    for (let i = 0; i < n; i++) count *= int();
    pos += nameBytes;
    const header = Buffer.from(source.subarray(start, pos));
    const size = count * { 0: 4, 1: 2, 6: 22 / 32, 8: 34 / 32 }[type];
    if (!Number.isInteger(size) || pos + size > source.length) throw Error('Unexpected tensor');
    let data = source.subarray(pos, pos + size);
    pos += size;
    if (!compact && type === 6) {
      const out = Buffer.alloc((count / 32) * 34);
      for (let i = 0, j = 0; i < size; i += 22, j += 34) {
        out[j] = data[i];
        out[j + 1] = data[i + 1];
        const high = data.readUInt32LE(i + 2);
        for (let k = 0; k < 32; k++) {
          const low = (data[i + 6 + (k % 16)] >>> (k < 16 ? 0 : 4)) & 15;
          out[j + 2 + k] = low + 16 * ((high >>> k) & 1) - 16;
        }
      }
      data = out;
      header.writeInt32LE(8, 8);
    }
    meta.push(header);
    weights.push(data, Buffer.alloc((64 - (data.length % 64)) % 64));
  }
  for (const [name, chunks, expected] of [
    [
      'small.meta',
      meta,
      baseStudy
        ? '47fa5fec449e038dce5daa5ba8927ea864346027ddff60bed9c4fd37eb92ba5c'
        : compact
          ? 'd5ed51ae4f6db86cbb3752016ea73a5557f0d456c8df9287d12e79da9143f97a'
          : '1e2935c90a739f878383ccc0536cbe24ca63c4b8e0c6f778b5cd5ae1becd51f4',
    ],
    [
      'small.weights',
      weights,
      baseStudy
        ? '880bf636fd3dd89beebed8301276ebb7d1702f671472b7f48c3c95c98403bb0b'
        : compact
          ? 'c6910d63f6cc12c9c7a4bf50ea8aa4c7869ea47b22d6a7e57b8e4c26c16d8225'
          : '5e1903603902a70e1c735de6b07fb21c705e39fd1d8e6a44e2cb97c4670eac0d',
    ],
  ]) {
    const buf = Buffer.concat(chunks);
    if (hash(buf) !== expected) throw Error('Voice tensor verification failed: ' + name);
    writeFileSync(join(dest, name), buf);
  }
}
