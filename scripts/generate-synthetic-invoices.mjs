#!/usr/bin/env node
/**
 * Regenerates fixtures/synthetic-invoices (images, truth JSON, catalogue CSV) from the seeded spec
 * in packages/ingest/src/synthetic/spec.ts, rendering in headless Chromium (canvas).
 *
 *   node scripts/generate-synthetic-invoices.mjs [--out fixtures/synthetic-invoices]
 *
 * Needs `pnpm build` first (it uses the compiled @dawa/ingest). The images are fully synthetic:
 * invented suppliers and trade names. The checked-in files are the fixture; regenerating on another
 * machine changes pixels (fonts), so only do it when the spec changes.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startReaderBrowser } from './lib/reader-browser.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const outIdx = argv.indexOf('--out');
const out = resolve(root, outIdx >= 0 ? (argv[outIdx + 1] ?? '') : 'fixtures/synthetic-invoices');

const { buildSyntheticInvoices, truthFromSpec, syntheticCatalogueCsv } =
  await import('../packages/ingest/dist/synthetic/spec.js');

mkdirSync(join(out, 'images'), { recursive: true });
mkdirSync(join(out, 'truth'), { recursive: true });
const harness = await startReaderBrowser();
try {
  for (const spec of buildSyntheticInvoices()) {
    const truth = truthFromSpec(spec);
    const pages = await harness.page.evaluate(
      (s) => globalThis.__dawaReader.renderSynthetic(s),
      spec,
    );
    pages.forEach((b64, i) => {
      writeFileSync(join(out, 'images', truth.images[i].file), Buffer.from(b64, 'base64'));
    });
    writeFileSync(join(out, 'truth', `${spec.id}.json`), `${JSON.stringify(truth, null, 2)}\n`);
    console.log(
      `${spec.id}: ${String(pages.length)} page(s), ${String(truth.line_items.length)} lines`,
    );
  }
  writeFileSync(join(out, 'catalogue.csv'), syntheticCatalogueCsv());
} finally {
  await harness.close();
}
