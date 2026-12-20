import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { matchList, merge, needsRetry } from '../web/src/pos/voice-match.ts';
import { speechWindow } from '../web/src/pos/voice-engine.ts';
const root = process.argv[2];
const read = (file) => JSON.parse(readFileSync(root + '/' + file, 'utf8'));
const db = new DatabaseSync(root + '/natural-lists/test.sqlite', { readOnly: true });
const index = read('order-study/names.json'),
  manifest = read('natural-lists/plan.json');
const products = new Map(
  read('sale/inventory.json').map(([id, brandName, genericName, , , form]) => [
    id,
    {
      id,
      brandName,
      genericName: genericName || '',
      synonyms: [],
      units: (
        {
          tablet: ['tablet', 'strip'],
          capsule: ['capsule', 'strip'],
          liquid: ['bottle'],
          drops: ['bottle'],
          topical: ['tube'],
          injection: ['vial'],
        }[form] || [form]
      ).map((name) => ({ name, level: name })),
    },
  ]),
);
function score(a, b, k) {
  let d = Array(b.length + 1).fill(0);
  for (const t of a) {
    let prev = 0;
    for (let i = 1; i <= b.length; i++) {
      const r = b[i - 1],
        ok =
          r.unit === t.unit &&
          String(r.qty) === t.qty &&
          r.ids.slice(0, k).some((id) => index[t.name].ids.includes(id));
      const old = d[i];
      d[i] = Math.max(old, d[i - 1], prev + Number(ok));
      prev = old;
    }
  }
  return d.at(-1);
}
for (const { i, wav, seconds } of db
  .prepare('select i,wav,seconds from readings order by i')
  .iterate()) {
  const start = performance.now();
  const x = speechWindow(Float32Array.from(new Int16Array(wav.slice(44).buffer), (v) => v / 32768));
  async function decode(suffix) {
    const r = await fetch('http://127.0.0.1:18796/orders' + suffix, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:4186', 'Content-Type': 'application/octet-stream' },
      body: Int16Array.from(x, (v) => Math.round(v * 32768)),
    });
    if (!r.ok) throw Error(String(r.status));
    return matchList(products, (await r.json()).text);
  }
  const first = await decode('');
  const retry = needsRetry(first);
  const chosen = retry ? merge(first, await decode('/plain')) : first;
  const lines = chosen.map((l) => ({ ...l, ids: l.choices.map((p) => p.id) }));
  const elapsed = performance.now() - start;
  const expected = manifest.plan[i].map((j) => manifest.orders[j]);
  console.log(
    JSON.stringify({
      i,
      n: expected.length,
      detected: lines.length,
      ms: elapsed,
      retry,
      previous: seconds,
      hit: score(expected, lines, 1),
      top5: score(expected, lines, 5),
    }),
  );
}
