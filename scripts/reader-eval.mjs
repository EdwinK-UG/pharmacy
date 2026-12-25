#!/usr/bin/env node
/**
 * Invoice photo reader evaluation harness (docs/READER_EVAL.md).
 *
 *   pnpm reader:eval --truth <dir> --images-root <dir> [--catalogue <csv>] --out <report.json>
 *
 * Runs the SAME reader module the app uses (packages/ingest src/photo-reader.ts: preprocessing ->
 * PaddleOCR PP-OCRv6 tiny on onnxruntime-web wasm -> table reconstruction) in headless Chromium
 * over every invoice of the truth folder, aligns the lines it read to the truth lines, and writes
 * a metrics report. Fully offline: every request except to 127.0.0.1 is aborted and counted.
 *
 * Options
 *   --truth <dir>          folder of ground-truth JSON files, one per invoice (required)
 *   --images-root <dir>    folder the truth files' image paths are relative to (required)
 *   --catalogue <csv>      products to match descriptions against (id,brand_name,generic_name,strength,dosage_form)
 *   --nda <json>           NDA dictionary (default apps/web/src/reference/nda-dictionary.json)
 *   --out <file>           report path (required)
 *   --aggregate-only       (default) no invoice text, values or file names in the report
 *   --no-aggregate-only    also write what was read next to the truth (INVOICE CONTENT: keep private)
 *   --flags <spec>         reader flags for a single run: default | none | all | blue-ink,deskew,... | +x,-y
 *   --variants <list>      several runs to compare, "name=spec;name=spec". The first is the baseline.
 *                          Shortcut: --ab = baseline;blue-ink;deskew;reference;layout-memory;row-check;cleanup;all
 *   --assert <rules>       regression gate on the headline rates (percent), e.g.
 *                          "lineRecall>=95,default/qty>=90" (a "variant/" prefix picks the variant);
 *                          exit code 1 when a rule fails
 *   --assert-variant <n>   which variant the rules apply to (default: the last)
 *   --ocr-max-side <px>    longest side of the picture the OCR reads (default 2200; try 1600 / 3000)
 *   --limit <n>            only the first n invoices
 *   --dump-pages <file>    DEBUG ONLY: write the OCR tokens per page (INVOICE CONTENT: never share)
 *   --chromium <path>      Chromium executable (default: Playwright's, else /opt/pw-browsers/chromium)
 *
 * Needs `pnpm build` first (it uses the compiled packages) and the OCR assets
 * (`node scripts/prepare-ocr-assets.mjs`).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startReaderBrowser } from './lib/reader-browser.mjs';
import { PINNED_MODELS } from './ocr-model-pins.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const a = { aggregateOnly: true, flags: 'default', variants: null, limit: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => {
      const x = argv[++i];
      if (x === undefined) throw new Error(`${k} needs a value`);
      return x;
    };
    if (k === '--truth') a.truth = v();
    else if (k === '--images-root') a.imagesRoot = v();
    else if (k === '--catalogue') a.catalogue = v();
    else if (k === '--nda') a.nda = v();
    else if (k === '--out') a.out = v();
    else if (k === '--aggregate-only') a.aggregateOnly = true;
    else if (k === '--no-aggregate-only') a.aggregateOnly = false;
    else if (k === '--flags') a.flags = v();
    else if (k === '--variants') a.variants = v();
    else if (k === '--ab')
      a.variants =
        'baseline=none;blue-ink=blue-ink;deskew=deskew;reference=reference;layout-memory=layout-memory;row-check=row-check;cleanup=cleanup;all=all';
    else if (k === '--assert') a.assert = v();
    else if (k === '--assert-variant') a.assertVariant = v();
    else if (k === '--ocr-max-side') a.ocrMaxSide = Number(v());
    else if (k === '--limit') a.limit = Number(v());
    else if (k === '--chromium') a.chromium = v();
    else if (k === '--dump-pages') a.dumpPages = v();
    else if (k === '--help' || k === '-h') a.help = true;
    else throw new Error(`Unknown option ${k}`);
  }
  return a;
}

function loadTruth(dir, imagesRoot, parseTruthInvoice, limit) {
  const names = readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith('.json'))
    .sort();
  if (names.length === 0) throw new Error(`No *.json truth files in ${dir}`);
  const out = [];
  for (const name of limit ? names.slice(0, limit) : names) {
    const truth = parseTruthInvoice(JSON.parse(readFileSync(resolve(dir, name), 'utf8')), name);
    const images = truth.images
      .map((im, order) => ({ im, order }))
      .filter(({ im }) => !['ignore', 'skip'].includes(String(im.role ?? '').toLowerCase()))
      .sort((x, y) => (x.im.page ?? 0) - (y.im.page ?? 0) || x.order - y.order)
      .map(({ im }) => {
        const path = resolve(imagesRoot, im.file);
        const rel = relative(imagesRoot, path);
        if (rel.startsWith('..') || isAbsolute(rel)) {
          throw new Error(`${name}: image path escapes --images-root: ${im.file}`);
        }
        if (!existsSync(path)) throw new Error(`${name}: image not found: ${im.file}`);
        return { file: im.file, page: im.page ?? 1, path };
      });
    out.push({ truthFile: name, truth, images });
  }
  return out;
}

function expandVariants(args, parseFlags) {
  const specs = (args.variants ?? `run=${args.flags}`)
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  return specs.map((s) => {
    const eq = s.indexOf('=');
    const name = eq >= 0 ? s.slice(0, eq).trim() : s;
    const spec = eq >= 0 ? s.slice(eq + 1).trim() : s;
    return { name, spec, flags: parseFlags(spec) };
  });
}

/**
 * The clerk only confirms a layout after a read that worked: at least 3 lines, and the figures of
 * the lines that have qty, rate and amount agree (qty x rate = amount) for 80 % of them.
 */
function goodRead(draft) {
  if (draft.lines.length < 3) return false;
  const full = draft.lines.filter(
    (l) => l.invoicedQty > 0 && l.unitCostUgx > 0 && l.lineTotalUgx > 0,
  );
  if (full.length < 3) return false;
  const ok = full.filter(
    (l) =>
      Math.abs(l.invoicedQty * l.unitCostUgx - l.lineTotalUgx) <=
      Math.max(1, l.lineTotalUgx * 0.005),
  );
  return ok.length / full.length >= 0.8;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.truth || !args.imagesRoot || !args.out) {
    console.log(
      readFileSync(new URL(import.meta.url), 'utf8')
        .split('*/')[0]
        .replace(/^#!.*\n/, ''),
    );
    process.exit(args.help ? 0 : 2);
  }
  const ingestDist = resolve(root, 'packages/ingest/dist');
  if (!existsSync(resolve(ingestDist, 'eval/index.js'))) {
    throw new Error('packages/ingest is not built. Run `pnpm build` first.');
  }
  const ingest = await import('../packages/ingest/dist/index.js');
  const ev = await import('../packages/ingest/dist/eval/index.js');
  const core = await import('../packages/core/dist/reference.js');

  const imagesRoot = resolve(args.imagesRoot);
  const invoices = loadTruth(resolve(args.truth), imagesRoot, ev.parseTruthInvoice, args.limit);
  const variants = expandVariants(args, ingest.parseReaderFlags);

  // Matching data: catalogue CSV and the offline NDA dictionary (the same file the app bundles).
  const catalogue = args.catalogue
    ? ev.parseCatalogueCsv(readFileSync(resolve(args.catalogue), 'utf8'))
    : [];
  const ndaPath = resolve(args.nda ?? resolve(root, 'apps/web/src/reference/nda-dictionary.json'));
  const ndaEntries = existsSync(ndaPath)
    ? core.decodeNdaDictionary(JSON.parse(readFileSync(ndaPath, 'utf8')))
    : [];
  const makeMatcher = (flags) => {
    if (catalogue.length === 0 && !flags.reference) return undefined;
    const cache = new Map();
    return (description) => {
      const hit = cache.get(description);
      if (hit) return hit;
      const m = ingest.matchInvoiceLine({
        description,
        packBaseQty: 1,
        catalogue,
        aliases: [],
        reference: flags.reference ? { ndaEntries } : undefined,
      });
      const ids = [...m.candidates.map((c) => c.productId), ...m.suggestions.map((s) => s.refId)];
      cache.set(description, ids);
      return ids;
    };
  };

  // Image files are served to the page from 127.0.0.1 under opaque ids.
  const files = new Map();
  const urlOf = new Map();
  invoices.forEach((inv, i) =>
    inv.images.forEach((im, j) => {
      const id = `/__img/${String(i)}-${String(j)}`;
      files.set(id, im.path);
      urlOf.set(im.path, id);
    }),
  );

  const harness = await startReaderBrowser({ files, chromiumPath: args.chromium });
  const t0 = Date.now();
  const variantReports = [];
  let initMs = 0;
  let ocrCacheForDump;
  try {
    ({ initMs } = await harness.page.evaluate(() => globalThis.__dawaReader.initOcr()));
    console.error(
      `OCR ready in ${Math.round(initMs)} ms; ${String(invoices.length)} invoice(s), ${String(variants.length)} variant(s)`,
    );
    // OCR results are cached per (invoice, preprocessing flags): variants that differ only in logic reuse them.
    const ocrCache = new Map();
    ocrCacheForDump = ocrCache;
    for (const variant of variants) {
      const { blueInk, deskew, lotRecheck } = variant.flags;
      const pre = `${blueInk ? 'b' : '-'}${deskew ? 'd' : '-'}${lotRecheck ? 'r' : ''}`;
      const learned = new Map(); // supplier -> saved layout (layout memory simulation)
      const runs = [];
      for (const [idx, inv] of invoices.entries()) {
        const key = `${String(idx)}:${pre}`;
        let pages = ocrCache.get(key);
        let error = null;
        if (!pages) {
          try {
            const urls = inv.images.map((im) => `${harness.baseUrl}${urlOf.get(im.path)}`);
            const res = await harness.page.evaluate(
              ([u, f, m]) => globalThis.__dawaReader.ocrPages(u, f, m),
              [
                urls,
                [blueInk && 'blue-ink', deskew && 'deskew', lotRecheck && 'lot-recheck']
                  .filter(Boolean)
                  .join(',') || 'none',
                args.ocrMaxSide ?? 0,
              ],
            );
            pages = res.pages;
          } catch (e) {
            error = String(e).split('\n')[0];
            pages = [];
          }
          ocrCache.set(key, pages);
        }
        const supplier = inv.truth.supplier;
        const template = variant.flags.layoutMemory ? (learned.get(supplier) ?? null) : null;
        const draft = ingest.rereadFromTokens(pages, { flags: variant.flags, template });
        if (
          variant.flags.layoutMemory &&
          !learned.has(supplier) &&
          draft.layout?.source === 'header' &&
          goodRead(draft)
        ) {
          learned.set(supplier, { version: 1, columns: draft.layout.columns });
        }
        runs.push({
          truthFile: inv.truthFile,
          truth: inv.truth,
          pred: {
            supplierName: draft.supplierName,
            invoiceNo: draft.invoiceNo,
            invoiceDate: draft.invoiceDate,
            totalUgx: draft.totalUgx,
            lines: draft.lines,
            pageStats: draft.pageStats,
          },
          pages: inv.images.map((im, p) => ({
            file: im.file,
            page: im.page,
            timings: pages[p]?.timings ?? { preprocessMs: 0, ocrMs: 0 },
            tokenCount: pages[p]?.tokens.length ?? 0,
            preprocess: pages[p]?.preprocess ?? {
              rotationDeg: 0,
              orientationProbes: 0,
              blueInk: null,
              deskew: null,
            },
            ...(error ? { error } : {}),
          })),
        });
        process.stderr.write('.');
      }
      process.stderr.write(` ${variant.name}\n`);
      variantReports.push(
        ev.buildVariantReport(variant.name, variant.flags, runs, makeMatcher(variant.flags), {
          aggregateOnly: args.aggregateOnly,
        }),
      );
      variant.runs = runs;
    }
  } finally {
    await harness.close();
  }

  if (args.dumpPages) {
    const dump = [...(ocrCacheForDump ?? [])];
    writeFileSync(resolve(args.dumpPages), JSON.stringify(dump));
  }
  const environment = {
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    cpus: cpus().length,
    chromium: harness.chromiumVersion,
    ocrRuntime: 'onnxruntime-web wasm (headless Chromium)',
    ocrModels: PINNED_MODELS.map((m) => m.filename.replace(/_onnx_infer\.tar$/, '')).join(' + '),
    ocrInitMs: Math.round(initMs),
    wallClockSeconds: Math.round((Date.now() - t0) / 1000),
    blockedExternalRequests: harness.blocked.length,
    pageErrors: harness.pageErrors.length,
    catalogueProducts: catalogue.length,
    ndaEntries: ndaEntries.length,
    layoutMemory: 'simulated: first invoice per supplier teaches the layout',
  };
  const report = ev.buildReport(variantReports, variants[0].runs, environment, {
    aggregateOnly: args.aggregateOnly,
  });
  if (args.aggregateOnly) ev.assertAggregateOnly(report);
  mkdirSync(dirname(resolve(args.out)), { recursive: true });
  writeFileSync(resolve(args.out), `${JSON.stringify(report, null, 2)}\n`);

  // Console summary: aggregate numbers only.
  const pct = (v) => (v === null || v === undefined ? '  n/a' : `${v.toFixed(1).padStart(5)}`);
  console.log(
    `\nReader evaluation: ${String(report.dataset.invoices)} invoice(s), ${String(report.dataset.images)} image(s), ${String(report.dataset.truthLines)} truth line(s)`,
  );
  console.log(
    'variant'.padEnd(16) + ' recall  prec   qty  price  amount  batch expiry   total  ms/page',
  );
  for (const v of report.variants) {
    const h = ev.headlineRates(v.metrics);
    console.log(
      v.name.padEnd(16) +
        [
          h.lineRecall,
          h.linePrecision,
          h.qty,
          h.unitPrice,
          h.amount,
          h.batch,
          h.expiry,
          h.grandTotal,
        ]
          .map(pct)
          .join(' ') +
        `  ${String(v.timing.totalMs.median).padStart(6)}`,
    );
  }
  console.log(
    `Report: ${resolve(args.out)}${args.aggregateOnly ? ' (aggregate-only)' : ' (FULL: contains invoice content)'}`,
  );
  if (args.assert) {
    // Rules are "rate>=pct" (for --assert-variant, default the last variant) or
    // "variant/rate>=pct" (for that variant), comma separated.
    const fallback = args.assertVariant
      ? report.variants.find((v) => v.name === args.assertVariant)
      : report.variants[report.variants.length - 1];
    const failed = [];
    for (const rule of args.assert
      .split(',')
      .map((r) => r.trim())
      .filter(Boolean)) {
      const m = /^(?:([A-Za-z0-9_+-]+)\/)?([A-Za-z0-9]+)\s*>=\s*([\d.]+)$/.exec(rule);
      if (!m) throw new Error(`Bad --assert rule "${rule}" (use [variant/]name>=percent)`);
      const target = m[1] ? report.variants.find((v) => v.name === m[1]) : fallback;
      if (!target) throw new Error(`--assert: variant "${m[1] ?? args.assertVariant}" not found`);
      const got = ev.headlineRates(target.metrics)[m[2]];
      if (got === undefined) throw new Error(`Unknown rate "${m[2]}" in --assert`);
      if (got === null || got < Number(m[3]))
        failed.push(`${target.name}/${m[2]} ${got === null ? 'n/a' : got.toFixed(1)} < ${m[3]}`);
    }
    if (failed.length > 0) {
      console.error(`ASSERTION FAILED: ${failed.join('; ')}`);
      process.exit(1);
    }
    console.log('Assertions passed.');
  }
  if (harness.blocked.length > 0) {
    console.error(
      `FAILED: ${String(harness.blocked.length)} request(s) to non-local hosts were blocked: ${[...new Set(harness.blocked)].join(', ')}`,
    );
    process.exit(1);
  }
  if (harness.pageErrors.length > 0) {
    console.error(`WARNING: ${String(harness.pageErrors.length)} page error(s) in the browser`);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
